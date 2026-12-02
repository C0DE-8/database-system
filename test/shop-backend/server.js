require("dotenv").config();

const express = require("express");
const multer = require("multer");
const { connectProject } = require("./diamond-sql");

const app = express();
const port = Number(process.env.PORT || 5050);
const siteId = process.env.SITE_ID || "shop";
const apiKey = process.env.API_KEY;
const dbmsUrl = process.env.DBMS_URL || "http://localhost:4000";

const db = connectProject(siteId, {
  apiKey,
  dbmsUrl
});
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 }
});

app.use(express.json());

app.get("/health", async (req, res) => {
  if (!hasFullApiKey(apiKey)) {
    return res.status(400).json({
      ok: false,
      error:
        "API_KEY must be the full key shown once when generated. The dashboard project list only shows key prefixes."
    });
  }

  try {
    const status = await db.status();
    res.json({ ok: true, gateway: status });
  } catch (error) {
    res.status(503).json({ ok: false, error: error.message });
  }
});

app.get("/products", async (req, res) => {
  try {
    const rows = await db.query("SELECT id, name, price, image_url FROM products ORDER BY id DESC LIMIT 25");
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/products/:id", async (req, res) => {
  try {
    const rows = await db.query("SELECT id, name, price, image_url FROM products WHERE id = ?", [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: "Product not found" });
    return res.json(rows[0]);
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.post("/products/:id/image", upload.single("image"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'An image file is required in the "image" field' });

  try {
    const products = await db.query(
      "SELECT id, image_file_id FROM products WHERE id = ?",
      [req.params.id]
    );
    if (!products.length) return res.status(404).json({ error: "Product not found" });

    const file = await db.uploadImage(req.file.buffer, {
      filename: req.file.originalname,
      contentType: req.file.mimetype
    });
    const publicImage = {
      ...file,
      url: new URL(file.url, dbmsUrl).toString()
    };

    let updateResult;
    try {
      updateResult = await db.query(
        "UPDATE products SET image_file_id = ?, image_url = ? WHERE id = ?",
        [file.id, publicImage.url, req.params.id]
      );
    } catch (error) {
      await db.deleteImage(file.id).catch((cleanupError) => {
        console.error(`Failed to remove unlinked image ${file.id}: ${cleanupError.message}`);
      });
      throw error;
    }

    if (!updateResult.affectedRows) {
      await db.deleteImage(file.id);
      return res.status(404).json({ error: "Product not found" });
    }

    if (products[0].image_file_id) {
      try {
        await db.deleteImage(products[0].image_file_id);
      } catch (error) {
        console.error(`Failed to remove replaced image ${products[0].image_file_id}: ${error.message}`);
        return res.status(500).json({
          error: "Image was replaced, but the previous image could not be removed",
          image: publicImage
        });
      }
    }

    return res.status(201).json({ image: publicImage });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.delete("/products/:id/image", async (req, res) => {
  let transaction;
  try {
    transaction = await db.beginTransaction();
    const products = await transaction.query(
      "SELECT id, image_file_id FROM products WHERE id = ?",
      [req.params.id]
    );
    if (!products.length) {
      await transaction.rollback();
      return res.status(404).json({ error: "Product not found" });
    }
    if (!products[0].image_file_id) {
      await transaction.rollback();
      return res.status(404).json({ error: "Product has no image" });
    }

    const fileId = products[0].image_file_id;
    const updateResult = await transaction.query(
      "UPDATE products SET image_file_id = NULL, image_url = NULL WHERE id = ?",
      [req.params.id]
    );
    if (!updateResult.affectedRows) {
      await transaction.rollback();
      return res.status(404).json({ error: "Product not found" });
    }
    await transaction.commit();
    await db.deleteImage(fileId);
    return res.json({ ok: true });
  } catch (error) {
    await transaction?.rollback().catch((rollbackError) => {
      console.error(`Failed to roll back product image deletion: ${rollbackError.message}`);
    });
    return res.status(500).json({ error: error.message });
  }
});

app.use((error, req, res, next) => {
  if (error instanceof multer.MulterError) {
    return res.status(400).json({ error: error.message });
  }
  console.error(error);
  return res.status(500).json({ error: "Unexpected server error" });
});

const server = app.listen(port, () => {
  console.log(`Shop test backend listening on http://localhost:${port}`);
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`Port ${port} is already in use. Stop the existing shop server or set PORT to another value.`);
    process.exit(1);
  }

  throw error;
});

function hasFullApiKey(value) {
  return typeof value === "string" && value.startsWith("dbms_") && value.length > 30;
}
