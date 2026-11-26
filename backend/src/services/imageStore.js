const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { metadataPool } = require("../config/db");
const { config } = require("../config/config");

const IMAGE_TYPES = {
  "image/jpeg": { extension: "jpg", signature: (buffer) => buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff },
  "image/png": { extension: "png", signature: (buffer) => buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  "image/webp": { extension: "webp", signature: (buffer) => buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP" },
  "image/gif": { extension: "gif", signature: (buffer) => ["GIF87a", "GIF89a"].includes(buffer.toString("ascii", 0, 6)) }
};

class ImageStore {
  constructor(uploadsDirectory = config.uploadsDirectory) {
    this.uploadsDirectory = path.resolve(uploadsDirectory);
  }

  projectDirectory(project) {
    return path.join(
      this.uploadsDirectory,
      `${safeSegment(project.siteId)}-${project.id}`
    );
  }

  async saveUpload(project, uploadedFile) {
    const buffer = await fs.readFile(uploadedFile.path);
    const imageType = IMAGE_TYPES[uploadedFile.mimetype];

    if (!imageType || !imageType.signature(buffer)) {
      await fs.unlink(uploadedFile.path);
      const error = new Error("Uploaded file is not a supported image");
      error.status = 400;
      throw error;
    }

    const id = crypto.randomUUID();
    const directory = this.projectDirectory(project);
    const filename = `${id}.${imageType.extension}`;
    const storageKey = path.posix.join(path.basename(directory), filename);
    const destination = this.resolveStorageKey(storageKey);

    await fs.mkdir(directory, { recursive: true });
    await fs.rename(uploadedFile.path, destination);

    try {
      await metadataPool.execute(
        `INSERT INTO project_files
          (id, project_id, site_id, storage_key, original_name, mime_type, size_bytes)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          project.id,
          project.siteId,
          storageKey,
          originalFilename(uploadedFile.originalname),
          uploadedFile.mimetype,
          uploadedFile.size
        ]
      );
    } catch (error) {
      try {
        await fs.unlink(destination);
      } catch (cleanupError) {
        console.error(`Failed to remove unregistered image ${id}: ${cleanupError.message}`);
      }
      throw error;
    }

    return {
      id,
      originalName: originalFilename(uploadedFile.originalname),
      mimeType: uploadedFile.mimetype,
      sizeBytes: uploadedFile.size,
      createdAt: new Date().toISOString()
    };
  }

  async list(projectId, limit = 100) {
    const [files] = await metadataPool.execute(
      `SELECT id, original_name, mime_type, size_bytes, created_at
       FROM project_files
       WHERE project_id = ?
       ORDER BY created_at DESC
       LIMIT ?`,
      [projectId, limit]
    );

    return files.map((file) => ({
      id: file.id,
      originalName: file.original_name,
      mimeType: file.mime_type,
      sizeBytes: file.size_bytes,
      createdAt: file.created_at
    }));
  }

  async getById(id) {
    const [files] = await metadataPool.execute(
      `SELECT id, storage_key, mime_type, size_bytes
       FROM project_files
       WHERE id = ?
       LIMIT 1`,
      [id]
    );

    return files[0] || null;
  }

  async delete(projectId, id) {
    const [files] = await metadataPool.execute(
      `SELECT storage_key
       FROM project_files
       WHERE id = ? AND project_id = ?
       LIMIT 1`,
      [id, projectId]
    );
    if (!files.length) return false;

    try {
      await fs.unlink(this.resolveStorageKey(files[0].storage_key));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    await metadataPool.execute(
      "DELETE FROM project_files WHERE id = ? AND project_id = ?",
      [id, projectId]
    );
    return true;
  }

  async deleteProjectDirectory(project) {
    await fs.rm(this.projectDirectory(project), { recursive: true, force: true });
  }

  resolveStorageKey(storageKey) {
    const resolved = path.resolve(this.uploadsDirectory, storageKey);
    if (!resolved.startsWith(`${this.uploadsDirectory}${path.sep}`)) {
      throw new Error("Invalid image storage key");
    }
    return resolved;
  }
}

function safeSegment(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "project";
}

function originalFilename(value) {
  return path.basename(String(value || "image").replace(/\\/g, "/")).slice(0, 255);
}

function isSupportedImage(mimetype) {
  return Object.prototype.hasOwnProperty.call(IMAGE_TYPES, mimetype);
}

module.exports = {
  ImageStore,
  isSupportedImage
};
