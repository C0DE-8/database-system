const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const express = require("express");
const { metadataPool } = require("../src/config/db");
const { createGatewayRouter } = require("../src/routes/gateway.routes");
const { ImageStore } = require("../src/services/imageStore");

test("project image upload, delivery, listing, and deletion are scoped", async (t) => {
  const uploadsDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "dbms-files-"));
  const imageStore = new ImageStore(uploadsDirectory);
  const files = new Map();
  const originalExecute = metadataPool.execute;

  metadataPool.execute = async (sql, params) => {
    if (sql.includes("INSERT INTO project_files")) {
      const [id, projectId, siteId, storageKey, originalName, mimeType, sizeBytes] = params;
      files.set(id, {
        id,
        project_id: projectId,
        site_id: siteId,
        storage_key: storageKey,
        original_name: originalName,
        mime_type: mimeType,
        size_bytes: sizeBytes,
        created_at: new Date()
      });
      return [{ affectedRows: 1 }];
    }

    if (sql.includes("SELECT id, original_name")) {
      return [[...files.values()]
        .filter((file) => file.project_id === params[0])
        .slice(0, params[1])];
    }

    if (sql.includes("SELECT id, storage_key")) {
      const file = files.get(params[0]);
      return [file ? [{ ...file }] : []];
    }

    if (sql.includes("SELECT storage_key")) {
      const file = files.get(params[0]);
      return [file && file.project_id === params[1] ? [{ storage_key: file.storage_key }] : []];
    }

    if (sql.includes("DELETE FROM project_files")) {
      const [id, projectId] = params;
      const file = files.get(id);
      if (file?.project_id === projectId) files.delete(id);
      return [{ affectedRows: file?.project_id === projectId ? 1 : 0 }];
    }

    throw new Error(`Unexpected metadata query in test: ${sql}`);
  };

  const projectStore = {
    async verifyApiKey(siteId, apiKey) {
      if (siteId === "shop" && apiKey === "shop-key") {
        return { id: 10, siteId, enabled: true };
      }
      if (siteId === "other" && apiKey === "other-key") {
        return { id: 20, siteId, enabled: true };
      }
      return null;
    }
  };
  const app = express();
  app.use(express.json());
  app.use("/gateway", createGatewayRouter(projectStore, {}, { add: async () => {} }, imageStore));
  const server = http.createServer(app);

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    metadataPool.execute = originalExecute;
    await fs.rm(uploadsDirectory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const invalidHeaders = { "x-site-id": "shop", "x-api-key": "invalid" };
  const unauthorized = await fetch(`${baseUrl}/gateway/files`, { headers: invalidHeaders });
  assert.equal(unauthorized.status, 401);

  const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const form = new FormData();
  form.append("image", new Blob([imageBytes], { type: "image/png" }), "product.png");
  const headers = { "x-site-id": "shop", "x-api-key": "shop-key" };

  const invalidTypeForm = new FormData();
  invalidTypeForm.append("image", new Blob(["not an image"], { type: "text/plain" }), "notes.txt");
  const invalidTypeResponse = await fetch(`${baseUrl}/gateway/files`, {
    method: "POST",
    headers,
    body: invalidTypeForm
  });
  assert.equal(invalidTypeResponse.status, 400);

  const invalidContentForm = new FormData();
  invalidContentForm.append("image", new Blob(["not a png"], { type: "image/png" }), "fake.png");
  const invalidContentResponse = await fetch(`${baseUrl}/gateway/files`, {
    method: "POST",
    headers,
    body: invalidContentForm
  });
  assert.equal(invalidContentResponse.status, 400);

  const uploadResponse = await fetch(`${baseUrl}/gateway/files`, {
    method: "POST",
    headers,
    body: form
  });
  assert.equal(uploadResponse.status, 201);
  const { file } = await uploadResponse.json();
  assert.equal(file.originalName, "product.png");
  assert.equal(file.url, `/gateway/files/${file.id}`);

  const imageResponse = await fetch(new URL(file.url, baseUrl));
  assert.equal(imageResponse.status, 200);
  assert.equal(imageResponse.headers.get("content-type"), "image/png");
  assert.equal(imageResponse.headers.get("cross-origin-resource-policy"), "cross-origin");
  assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), imageBytes);

  const listResponse = await fetch(`${baseUrl}/gateway/files`, { headers });
  assert.equal(listResponse.status, 200);
  assert.deepEqual((await listResponse.json()).files.map((item) => item.id), [file.id]);

  const otherProjectDelete = await fetch(`${baseUrl}/gateway/files/${file.id}`, {
    method: "DELETE",
    headers: { "x-site-id": "other", "x-api-key": "other-key" }
  });
  assert.equal(otherProjectDelete.status, 404);

  const deleteResponse = await fetch(`${baseUrl}/gateway/files/${file.id}`, {
    method: "DELETE",
    headers
  });
  assert.equal(deleteResponse.status, 200);
  assert.equal((await fetch(new URL(file.url, baseUrl))).status, 404);
});
