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

  router.post("/transactions", async (req, res) => {
    const disconnect = watchTransactionConnection(req, res, (id) =>
      connectionManager.rollbackTransaction(req.siteId, id)
    );
    try {
      const transactionId = await connectionManager.beginTransaction(req.siteId);
      disconnect.setTransactionId(transactionId);
      if (disconnect.isDisconnected()) {
        disconnect.stop();
        return;
      }
      return res.status(201).json({ transactionId });
    } catch (error) {
      if (res.destroyed) return;
      return res.status(error.status || 500).json({ error: error.message });
    }
  });

  router.post("/transactions/:id/query", async (req, res) => {
    const disconnect = watchTransactionConnection(req, res, (id) =>
      connectionManager.rollbackTransaction(req.siteId, id)
    );
    disconnect.setTransactionId(req.params.id);
    if (disconnect.isDisconnected()) {
      disconnect.stop();
      return;
    }

    const { sql, params = [] } = req.body;
    if (
      !isUuid(req.params.id) ||
      typeof sql !== "string" ||
      !sql.trim() ||
      !isSqlParams(params)
    ) {
      await connectionManager.rollbackTransaction(req.siteId, req.params.id).catch((error) => {
        if (error.status !== 404 && error.status !== 409) {
          console.error(`Failed to roll back invalid transaction request: ${error.message}`);
        }
      });
      disconnect.stop();
      if (res.destroyed) return;
      return res.status(400).json({ error: "A transaction ID, sql, and valid params are required" });
    }

    try {
      const rows = await connectionManager.queryTransaction(req.siteId, req.params.id, sql, params);
      if (disconnect.isDisconnected()) return;
      return res.json({ rows });
    } catch (error) {
      if (res.destroyed) return;
      return res.status(error.status || 500).json({ error: error.message });
    }
  });

  router.post("/transactions/:id/commit", async (req, res) => {
    const disconnect = watchTransactionConnection(req, res, (id) =>
      connectionManager.rollbackTransaction(req.siteId, id)
    );
    disconnect.setTransactionId(req.params.id);
    if (disconnect.isDisconnected()) {
      disconnect.stop();
      return;
    }

    try {
      await connectionManager.commitTransaction(req.siteId, req.params.id);
      if (disconnect.isDisconnected()) return;
      return res.json({ ok: true });
    } catch (error) {
      if (res.destroyed) return;
      return res.status(error.status || 500).json({ error: error.message });
    }
  });

  router.post("/transactions/:id/rollback", async (req, res) => {
    const disconnect = watchTransactionConnection(req, res, (id) =>
      connectionManager.rollbackTransaction(req.siteId, id)
    );
    disconnect.setTransactionId(req.params.id);
    if (disconnect.isDisconnected()) {
      disconnect.stop();
      return;
    }

    try {
      await connectionManager.rollbackTransaction(req.siteId, req.params.id);
      if (disconnect.isDisconnected()) return;
      return res.json({ ok: true });
    } catch (error) {
      if (res.destroyed) return;
      return res.status(error.status || 500).json({ error: error.message });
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

function isSqlParams(value) {
  return Array.isArray(value) || (
    value !== null &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function watchTransactionConnection(req, res, rollback) {
  let transactionId = null;
  let disconnected = req.aborted || res.destroyed;
  const stop = () => {
    res.off("close", onClose);
    res.off("finish", stop);
    req.off("aborted", onClose);
  };

  const rollbackOnDisconnect = () => {
    if (res.writableFinished) return;
    disconnected = true;
    if (!transactionId) return;
    rollback(transactionId).catch((error) => {
      if (error.status !== 404 && error.status !== 409) {
        console.error(`Failed to roll back disconnected transaction ${transactionId}: ${error.message}`);
      }
    });
  };
  const onClose = () => {
    rollbackOnDisconnect();
    stop();
  };
  res.once("close", onClose);
  res.once("finish", stop);
  req.once("aborted", onClose);

  return {
    setTransactionId(id) {
      transactionId = id;
      if (disconnected) rollbackOnDisconnect();
    },
    isDisconnected() {
      return disconnected;
    },
    stop
  };
}

module.exports = { createGatewayRouter };
