const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const express = require("express");
const { ConnectionManager } = require("../src/services/connectionManager");
const { createGatewayRouter } = require("../src/routes/gateway.routes");
const { connectProject } = require("../../test/shop-backend/diamond-sql");

test("gateway transactions keep one connection through query and commit or rollback", async (t) => {
  const calls = [];
  const connections = [];
  const projectStore = {
    async verifyApiKey(siteId, apiKey) {
      return ["shop", "other"].includes(siteId) && apiKey === `${siteId}-key`
        ? { id: 1, siteId }
        : null;
    },
    async list() {
      return [];
    }
  };
  const manager = new ConnectionManager(projectStore, { add: async () => {} }, { emit() {} });
  manager.getPool = async () => ({
    async getConnection() {
      const connectionId = connections.length + 1;
      const connection = {
        async beginTransaction() {
          calls.push([connectionId, "begin"]);
        },
        async execute(sql, params) {
          calls.push([connectionId, "execute", sql, params]);
          if (sql === "FAIL") throw new Error("query failed");
          if (sql === "WAIT") {
            await new Promise((resolve) => setTimeout(resolve, 30));
          }
          return [[{ connectionId }]];
        },
        async commit() {
          calls.push([connectionId, "commit"]);
        },
        async rollback() {
          calls.push([connectionId, "rollback"]);
        },
        release() {
          calls.push([connectionId, "release"]);
        }
      };
      connections.push(connection);
      return connection;
    }
  });
  manager.recordQueryActivity = async () => {};
  manager.recordConnectionEvent = async () => {};
  manager.broadcast = async () => {};

  const app = express();
  app.use(express.json());
  app.use("/gateway", createGatewayRouter(projectStore, manager, { add: async () => {} }, {}));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await manager.closeAll();
  });

  const db = connectProject("shop", {
    apiKey: "shop-key",
    dbmsUrl: `http://127.0.0.1:${server.address().port}`
  });

  const committed = await db.beginTransaction();
  const wrongOwnerResponse = await fetch(
    `${db.dbmsUrl}/gateway/transactions/${committed.transactionId}/query`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-site-id": "other",
        "x-api-key": "other-key"
      },
      body: JSON.stringify({ sql: "SELECT ?", params: [1] })
    }
  );
  assert.equal(wrongOwnerResponse.status, 404);
  assert.deepEqual(await committed.query("SELECT ?", [1]), [{ connectionId: 1 }]);
  await committed.commit();
  assert.deepEqual(calls.slice(0, 4), [
    [1, "begin"],
    [1, "execute", "SELECT ?", [1]],
    [1, "commit"],
    [1, "release"]
  ]);

  const rolledBack = await db.beginTransaction();
  await rolledBack.rollback();
  assert.deepEqual(calls.slice(4), [
    [2, "begin"],
    [2, "rollback"],
    [2, "release"]
  ]);

  const failed = await db.beginTransaction();
  await assert.rejects(failed.query("FAIL"), /query failed/);
  assert.deepEqual(calls.slice(7), [
    [3, "begin"],
    [3, "execute", "FAIL", []],
    [3, "rollback"],
    [3, "release"]
  ]);

  manager.transactionIdleTimeoutMs = 10;
  await db.beginTransaction();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(calls.slice(11), [
    [4, "begin"],
    [4, "rollback"],
    [4, "release"]
  ]);
  assert.equal(manager.transactions.size, 0);
});

test("gateway rolls back a transaction when its query client disconnects", async (t) => {
  const calls = [];
  let executeStarted;
  let connectionReleased;
  const started = new Promise((resolve) => {
    executeStarted = resolve;
  });
  const released = new Promise((resolve) => {
    connectionReleased = resolve;
  });
  const projectStore = {
    async verifyApiKey(siteId, apiKey) {
      return siteId === "shop" && apiKey === "shop-key" ? { id: 1, siteId } : null;
    },
    async list() {
      return [];
    }
  };
  const manager = new ConnectionManager(projectStore, { add: async () => {} }, { emit() {} });
  manager.getPool = async () => ({
    async getConnection() {
      return {
        async beginTransaction() {
          calls.push("begin");
        },
        async execute() {
          calls.push("execute");
          executeStarted();
          await new Promise((resolve) => setTimeout(resolve, 30));
          return [[]];
        },
        async commit() {
          calls.push("commit");
        },
        async rollback() {
          calls.push("rollback");
        },
        release() {
          calls.push("release");
          connectionReleased();
        }
      };
    }
  });
  manager.recordQueryActivity = async () => {};
  manager.recordConnectionEvent = async () => {};
  manager.broadcast = async () => {};

  const app = express();
  app.use(express.json());
  app.use("/gateway", createGatewayRouter(projectStore, manager, { add: async () => {} }, {}));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await manager.closeAll();
  });

  const headers = {
    "Content-Type": "application/json",
    "x-site-id": "shop",
    "x-api-key": "shop-key"
  };
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const beginResponse = await fetch(`${baseUrl}/gateway/transactions`, {
    method: "POST",
    headers,
    body: "{}"
  });
  const { transactionId } = await beginResponse.json();

  const controller = new AbortController();
  const query = fetch(`${baseUrl}/gateway/transactions/${transactionId}/query`, {
    method: "POST",
    headers,
    body: JSON.stringify({ sql: "WAIT", params: [] }),
    signal: controller.signal
  });
  await started;
  controller.abort();
  await assert.rejects(query, { name: "AbortError" });
  await Promise.race([
    released,
    new Promise((_, reject) => setTimeout(() => reject(new Error("Transaction was not rolled back")), 1000))
  ]);
  assert.deepEqual(calls, ["begin", "execute", "rollback", "release"]);
});
