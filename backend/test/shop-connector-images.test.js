const assert = require("node:assert/strict");
const test = require("node:test");
const { connectProject } = require("../../test/shop-backend/diamond-sql");

test("shop connector sends authenticated multipart images to the gateway", async (t) => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("/gateway/files") && options.method === "POST") {
      return Response.json({ file: { id: "image-id", url: "/gateway/files/image-id" } }, { status: 201 });
    }
    if (url.endsWith("/gateway/files?limit=100")) {
      return Response.json({ files: [{ id: "image-id" }] });
    }
    return Response.json({ ok: true, id: "image-id" });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const db = connectProject("shop", {
    apiKey: "shop-key",
    dbmsUrl: "https://dbms.example.com/api"
  });
  assert.equal(db.dbmsUrl, "https://dbms.example.com");

  const image = await db.uploadImage(Buffer.from("png"), {
    filename: "product.png",
    contentType: "image/png"
  });
  assert.equal(image.id, "image-id");
  assert.equal(requests[0].url, "https://dbms.example.com/gateway/files");
  assert.equal(requests[0].options.method, "POST");
  assert.equal(requests[0].options.headers["x-site-id"], "shop");
  assert.equal(requests[0].options.headers["x-api-key"], "shop-key");
  assert.equal(requests[0].options.headers["Content-Type"], undefined);
  assert.equal(requests[0].options.body.get("image").name, "product.png");

  assert.deepEqual(await db.listImages(), [{ id: "image-id" }]);
  assert.deepEqual(await db.deleteImage("image-id"), { ok: true, id: "image-id" });
});
