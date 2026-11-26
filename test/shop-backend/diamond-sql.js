function connectProject(siteId, options = {}) {
  const resolvedSiteId = siteId || options.siteId || process.env.SITE_ID;
  const apiKey = options.apiKey || process.env.API_KEY;
  const dbmsUrl = normalizeUrl(options.dbmsUrl || process.env.DBMS_URL || "http://localhost:4000");
  const timeoutMs = Number(options.timeoutMs || process.env.DBMS_TIMEOUT_MS || 15000);

  if (!resolvedSiteId) throw new Error("siteId or SITE_ID is required");
  if (!apiKey) throw new Error("API_KEY is required");
  if (!dbmsUrl) throw new Error("DBMS_URL is required");
  if (!globalThis.fetch) {
    throw new Error("global fetch is required. Use Node.js 18+.");
  }

  async function gatewayRequest(path, body) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(`${dbmsUrl}${path}`, {
        method: path === "/gateway/status" ? "GET" : "POST",
        headers: {
          "Content-Type": "application/json",
          "x-site-id": resolvedSiteId,
          "x-api-key": apiKey
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload.error || payload.message || `DBMS request failed with ${response.status}`);
      }

      return payload;
    } catch (error) {
      if (error.name === "AbortError") {
        throw new Error(`DBMS request timed out after ${timeoutMs}ms`);
      }

      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function imageRequest(path, { method = "GET", body, multipart = false } = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const headers = {
        "x-site-id": resolvedSiteId,
        "x-api-key": apiKey
      };
      if (!multipart) headers["Content-Type"] = "application/json";

      const response = await fetch(`${dbmsUrl}${path}`, {
        method,
        headers,
        body: multipart ? body : body ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload.error || payload.message || `DBMS request failed with ${response.status}`);
      }
      return payload;
    } catch (error) {
      if (error.name === "AbortError") {
        throw new Error(`DBMS request timed out after ${timeoutMs}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    siteId: resolvedSiteId,
    dbmsUrl,

    async query(sql, params = []) {
      const payload = await gatewayRequest("/gateway/query", { sql, params });
      return payload.rows || [];
    },

    async execute(sql, params = []) {
      return this.query(sql, params);
    },

    async status() {
      return gatewayRequest("/gateway/status");
    },

    async uploadImage(data, { filename = "image", contentType = "application/octet-stream" } = {}) {
      if (!(Buffer.isBuffer(data) || data instanceof Uint8Array)) {
        throw new TypeError("Image data must be a Buffer or Uint8Array");
      }
      if (typeof FormData === "undefined" || typeof Blob === "undefined") {
        throw new Error("FormData and Blob are required. Use Node.js 18+.");
      }

      const form = new FormData();
      form.append("image", new Blob([data], { type: contentType }), filename);
      const payload = await imageRequest("/gateway/files", {
        method: "POST",
        body: form,
        multipart: true
      });
      return payload.file;
    },

    async listImages({ limit = 100 } = {}) {
      const payload = await imageRequest(`/gateway/files?limit=${encodeURIComponent(limit)}`);
      return payload.files || [];
    },

    async deleteImage(id) {
      return imageRequest(`/gateway/files/${encodeURIComponent(id)}`, { method: "DELETE" });
    }
  };
}

function normalizeUrl(url) {
  return String(url || "").replace(/\/+$/, "").replace(/\/api$/i, "");
}

module.exports = { connectProject };
