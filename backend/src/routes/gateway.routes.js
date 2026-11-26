const fs = require("fs");
const multer = require("multer");
const crypto = require("crypto");
const { config } = require("../config/config");
const { isSupportedImage } = require("../services/imageStore");

function createGatewayRouter(projectStore, connectionManager, activityLog, imageStore) {
  const router = require("express").Router();

  const upload = multer({
    storage: multer.diskStorage({
      destination(req, file, callback) {
        const directory = imageStore.projectDirectory(req.project);
        fs.mkdir(directory, { recursive: true }, (error) => callback(error, directory));
      },
      filename(req, file, callback) {
        callback(null, `${crypto.randomUUID()}.upload`);
      }
    }),
    limits: {
      fileSize: config.maxImageUploadBytes,
      files: 1,
      fields: 0,
      parts: 1
    },
    fileFilter(req, file, callback) {
      if (!isSupportedImage(file.mimetype)) {
        const error = new Error("Only JPEG, PNG, WebP, and GIF images are supported");
        error.status = 400;
        return callback(error);
      }
      return callback(null, true);
    }
  });

  router.get("/files/:fileId", async (req, res) => {
    if (!isUuid(req.params.fileId)) {
      return res.status(404).json({ error: "Image not found" });
    }

    try {
      const file = await imageStore.getById(req.params.fileId);
      if (!file) return res.status(404).json({ error: "Image not found" });

      const filePath = imageStore.resolveStorageKey(file.storage_key);
      return res
        .set("Content-Type", file.mime_type)
        .set("Content-Length", String(file.size_bytes))
        .set("Content-Disposition", "inline")
        .set("Cache-Control", "public, max-age=3600")
        .set("Cross-Origin-Resource-Policy", "cross-origin")
        .set("X-Content-Type-Options", "nosniff")
        .sendFile(filePath, (error) => {
          if (error && !res.headersSent) {
            res.status(error.statusCode === 404 ? 404 : 500).json({
              error: error.statusCode === 404 ? "Image not found" : "Unable to serve image"
            });
          }
        });
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.message });
    }
  });

  router.use(async (req, res, next) => {
    try {
      const siteId = req.headers["x-site-id"] || req.body?.siteId;
      const apiKey = req.headers["x-api-key"];
      const project = await projectStore.verifyApiKey(siteId, apiKey);

      if (!project) {
        await activityLog.add("auth", `Gateway auth failed for ${siteId || "unknown"}`, { siteId });
        return res.status(401).json({ error: "Invalid API key" });
      }

      req.siteId = siteId;
      req.project = project;
      return next();
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  });

  router.get("/status", async (req, res) => {
    const online = await connectionManager.ping(req.siteId);
    res.json({ siteId: req.siteId, online });
  });

  router.post("/query", async (req, res) => {
    const { sql, params } = req.body;
    if (!sql || typeof sql !== "string") {
      return res.status(400).json({ error: "sql is required" });
    }

    try {
      const rows = await connectionManager.query(req.siteId, sql, params || []);
      return res.json({ rows });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  });

  router.post("/files", (req, res, next) => {
    upload.single("image")(req, res, (error) => {
      if (!error) return next();
      const status = error instanceof multer.MulterError ? 400 : error.status || 500;
      return res.status(status).json({ error: error.message });
    });
  }, async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: 'An image file is required in the "image" field' });
    }

    try {
      const file = await imageStore.saveUpload(req.project, req.file);
      return res.status(201).json({
        file: {
          ...file,
          url: imageUrl(file.id)
        }
      });
    } catch (error) {
      if (req.file?.path) {
        await fs.promises.unlink(req.file.path).catch((cleanupError) => {
          if (cleanupError.code !== "ENOENT") {
            console.error(`Failed to clean up rejected image: ${cleanupError.message}`);
          }
        });
      }
      return res.status(error.status || 500).json({ error: error.message });
    }
  });

  router.get("/files", async (req, res) => {
    const requestedLimit = Number(req.query.limit || 100);
    if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) {
      return res.status(400).json({ error: "limit must be an integer from 1 to 100" });
    }

    try {
      const files = await imageStore.list(req.project.id, requestedLimit);
      return res.json({
        files: files.map((file) => ({ ...file, url: imageUrl(file.id) }))
      });
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.message });
    }
  });

  router.delete("/files/:fileId", async (req, res) => {
    if (!isUuid(req.params.fileId)) {
      return res.status(404).json({ error: "Image not found" });
    }

    try {
      const deleted = await imageStore.delete(req.project.id, req.params.fileId);
      if (!deleted) return res.status(404).json({ error: "Image not found" });
      return res.json({ ok: true, id: req.params.fileId });
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.message });
    }
  });

  return router;
}

function imageUrl(id) {
  const path = `/gateway/files/${encodeURIComponent(id)}`;
  return config.publicUrl ? `${config.publicUrl}${path}` : path;
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

module.exports = { createGatewayRouter };
