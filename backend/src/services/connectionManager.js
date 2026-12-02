const mysql = require("mysql2/promise");
const crypto = require("crypto");
const { metadataPool } = require("../config/db");

class ConnectionManager {
  constructor(projectStore, activityLog, io) {
    this.projectStore = projectStore;
    this.activityLog = activityLog;
    this.io = io;
    this.pools = new Map();
    this.stats = new Map();
    this.transactions = new Map();
    this.transactionIdleTimeoutMs = 5 * 60 * 1000;
  }

  async getPool(siteId) {
    const project = await this.projectStore.get(siteId);
    if (!project || !project.enabled) {
      const error = new Error("Project is not available");
      error.status = 404;
      throw error;
    }

    if (this.pools.has(siteId)) {
      return this.pools.get(siteId);
    }

    const credentials = await this.projectStore.getCredentials(siteId);
    const pool = mysql.createPool({
      host: credentials.host || "localhost",
      port: credentials.port || 3306,
      user: credentials.user || "root",
      password: credentials.password || "",
      database: credentials.database,
      waitForConnections: true,
      connectionLimit: credentials.connectionLimit || 10,
      queueLimit: credentials.queueLimit || 0,
      enableKeepAlive: true,
      keepAliveInitialDelay: 0,
      namedPlaceholders: true
    });

    this.pools.set(siteId, pool);
    const stats = this.ensureStats(siteId);
    stats.status = "online";
    stats.lastConnectedAt = new Date().toISOString();
    stats.lastError = null;
    await this.recordConnectionEvent(siteId, "pool_created", `Pool created for ${siteId}`, {});
    await this.activityLog.add("connection", `Pool created for ${siteId}`, { siteId });
    await this.broadcast();
    return pool;
  }

  async query(siteId, sql, params = []) {
    const startedAt = Date.now();
    const stats = this.ensureStats(siteId);
    stats.activeQueries += 1;
    stats.totalQueries += 1;
    await this.broadcast();

    try {
      const pool = await this.getPool(siteId);
      const [rows] = await pool.execute(sql, params);
      stats.status = "online";
      stats.lastError = null;
      await this.recordQueryActivity(siteId, sql, Date.now() - startedAt, "success", null);
      await this.activityLog.add("query", `Query executed for ${siteId}`, {
        siteId,
        durationMs: Date.now() - startedAt,
        sql: redactSql(sql)
      });
      return rows;
    } catch (error) {
      stats.status = "offline";
      stats.failedQueries += 1;
      stats.lastError = error.message;
      await this.reconnect(siteId);
      await this.recordConnectionEvent(siteId, "error", error.message, { sql: redactSql(sql) });
      await this.recordQueryActivity(siteId, sql, Date.now() - startedAt, "failed", error.message);
      await this.activityLog.add("error", `Query failed for ${siteId}: ${error.message}`, {
        siteId,
        sql: redactSql(sql)
      });
      throw error;
    } finally {
      stats.activeQueries = Math.max(0, stats.activeQueries - 1);
      await this.broadcast();
    }
  }

  async beginTransaction(siteId) {
    const pool = await this.getPool(siteId);
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const id = crypto.randomUUID();
      const transaction = {
        id,
        siteId,
        connection,
        queue: Promise.resolve(),
        state: "active",
        closed: false,
        failed: false,
        pendingQueries: 0,
        timeout: null
      };
      this.transactions.set(id, transaction);
      this.refreshTransactionTimeout(transaction);
      return id;
    } catch (error) {
      await connection.rollback().catch((rollbackError) => {
        console.error(`Failed to clean up an unregistered transaction: ${rollbackError.message}`);
      });
      connection.release();
      throw error;
    }
  }

  async queryTransaction(siteId, id, sql, params = []) {
    const transaction = this.getTransaction(siteId, id);
    transaction.pendingQueries += 1;
    this.refreshTransactionTimeout(transaction);

    const startedAt = Date.now();
    const stats = this.ensureStats(siteId);
    stats.activeQueries += 1;
    stats.totalQueries += 1;

    try {
      const [rows] = await this.enqueueTransactionOperation(transaction, async () => {
        if (transaction.closed || transaction.failed) {
          throw transactionError("Transaction is no longer active", 409);
        }

        try {
          await this.broadcast();
          const result = await transaction.connection.execute(sql, params);
          stats.status = "online";
          stats.lastError = null;
          await this.recordQueryActivity(siteId, sql, Date.now() - startedAt, "success", null);
          await this.activityLog.add("query", `Query executed for ${siteId}`, {
            siteId,
            durationMs: Date.now() - startedAt,
            sql: redactSql(sql)
          });
          return result;
        } catch (error) {
          transaction.failed = true;
          transaction.state = "closing";
          this.clearTransactionTimeout(transaction);
          await this.finishTransaction(transaction, "rollback").catch((rollbackError) => {
            console.error(`Failed to roll back transaction ${id}: ${rollbackError.message}`);
          });
          throw error;
        }
      });
      return rows;
    } catch (error) {
      stats.status = "offline";
      stats.failedQueries += 1;
      stats.lastError = error.message;
      if (!transaction.closed && !transaction.failed) {
        transaction.failed = true;
        transaction.state = "closing";
        this.clearTransactionTimeout(transaction);
        await this.finishTransaction(transaction, "rollback").catch((rollbackError) => {
          console.error(`Failed to roll back transaction ${id}: ${rollbackError.message}`);
        });
      }
      await this.recordConnectionEvent(siteId, "error", error.message, { sql: redactSql(sql) });
      await this.recordQueryActivity(siteId, sql, Date.now() - startedAt, "failed", error.message);
      await this.activityLog.add("error", `Query failed for ${siteId}: ${error.message}`, {
        siteId,
        sql: redactSql(sql)
      });
      throw error;
    } finally {
      transaction.pendingQueries -= 1;
      if (transaction.state === "active") this.refreshTransactionTimeout(transaction);
      stats.activeQueries = Math.max(0, stats.activeQueries - 1);
      await this.broadcast().catch((error) => {
        console.error(`Failed to broadcast transaction query status: ${error.message}`);
      });
    }
  }

  async commitTransaction(siteId, id) {
    const transaction = this.getTransaction(siteId, id);
    transaction.state = "closing";
    this.clearTransactionTimeout(transaction);

    return this.enqueueTransactionOperation(transaction, async () => {
      if (transaction.closed || transaction.failed) {
        throw transactionError("Transaction is no longer active", 409);
      }

      try {
        await transaction.connection.commit();
      } catch (error) {
        await this.finishTransaction(transaction, "rollback").catch((rollbackError) => {
          console.error(`Failed to roll back transaction ${id}: ${rollbackError.message}`);
        });
        throw error;
      }

      this.releaseTransaction(transaction);
      return true;
    });
  }

  async rollbackTransaction(siteId, id) {
    const transaction = this.getTransaction(siteId, id);
    transaction.state = "closing";
    this.clearTransactionTimeout(transaction);

    return this.enqueueTransactionOperation(transaction, async () => {
      if (transaction.closed) return false;
      await this.finishTransaction(transaction, "rollback");
      return true;
    });
  }

  async ping(siteId) {
    try {
      const pool = await this.getPool(siteId);
      await pool.query("SELECT 1");
      const stats = this.ensureStats(siteId);
      stats.status = "online";
      stats.lastError = null;
      await this.recordConnectionEvent(siteId, "online", `${siteId} is online`, {});
      await this.broadcast();
      return true;
    } catch (error) {
      const stats = this.ensureStats(siteId);
      stats.status = "offline";
      stats.lastError = error.message;
      await this.recordConnectionEvent(siteId, "offline", error.message, {});
      await this.broadcast();
      return false;
    }
  }

  async reconnect(siteId) {
    await this.rollbackTransactions(siteId);
    const pool = this.pools.get(siteId);
    if (pool) {
      this.pools.delete(siteId);
      await pool.end().catch(() => {});
    }
    await this.recordConnectionEvent(siteId, "reconnect", `Pool reset for ${siteId}`, {});
  }

  async close(siteId) {
    await this.rollbackTransactions(siteId);
    const pool = this.pools.get(siteId);
    if (pool) {
      await pool.end();
      this.pools.delete(siteId);
    }
    const stats = this.ensureStats(siteId);
    stats.status = "offline";
    await this.recordConnectionEvent(siteId, "pool_closed", `Pool closed for ${siteId}`, {});
    await this.broadcast();
  }

  async closeAll() {
    await this.rollbackTransactions();
    await Promise.all([...this.pools.keys()].map((siteId) => this.close(siteId)));
  }

  async pingAll() {
    const projects = await this.projectStore.list();
    const results = await Promise.all(
      projects.map(async (project) => ({
        siteId: project.siteId,
        online: await this.ping(project.siteId)
      }))
    );
    return results;
  }

  async snapshot() {
    const projects = await this.projectStore.list();
    return projects.map((project) => ({
      ...project,
      connection: this.ensureStats(project.siteId),
      poolOpen: this.pools.has(project.siteId)
    }));
  }

  ensureStats(siteId) {
    if (!this.stats.has(siteId)) {
      this.stats.set(siteId, {
        status: "offline",
        activeQueries: 0,
        totalQueries: 0,
        failedQueries: 0,
        lastConnectedAt: null,
        lastError: null
      });
    }
    return this.stats.get(siteId);
  }

  async broadcast() {
    this.io.emit("status", await this.snapshot());
  }

  async recordConnectionEvent(siteId, eventType, message, metadata) {
    const project = await this.projectStore.getRaw(siteId);
    await metadataPool
      .execute(
        `INSERT INTO connection_events (project_id, site_id, event_type, message, metadata)
         VALUES (?, ?, ?, ?, ?)`,
        [project?.id || null, siteId, eventType, message.slice(0, 500), JSON.stringify(metadata || {})]
      )
      .catch((error) => {
        console.error(`Failed to write connection event: ${error.message}`);
      });
  }

  async recordQueryActivity(siteId, sql, durationMs, status, errorMessage) {
    const project = await this.projectStore.getRaw(siteId);
    await metadataPool
      .execute(
        `INSERT INTO query_activity (project_id, site_id, sql_preview, duration_ms, status, error_message)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          project?.id || null,
          siteId,
          redactSql(sql),
          Number(durationMs || 0),
          status,
          errorMessage ? errorMessage.slice(0, 500) : null
        ]
      )
      .catch((error) => {
        console.error(`Failed to write query activity: ${error.message}`);
      });
  }

  getTransaction(siteId, id) {
    const transaction = this.transactions.get(id);
    if (!transaction || transaction.siteId !== siteId) {
      throw transactionError("Transaction not found", 404);
    }
    if (transaction.state !== "active") {
      throw transactionError("Transaction is no longer active", 409);
    }
    return transaction;
  }

  enqueueTransactionOperation(transaction, operation) {
    const result = transaction.queue.then(operation);
    transaction.queue = result.catch(() => {});
    return result;
  }

  refreshTransactionTimeout(transaction) {
    this.clearTransactionTimeout(transaction);
    transaction.timeout = setTimeout(() => {
      if (transaction.state !== "active") return;
      if (transaction.pendingQueries > 0) {
        this.refreshTransactionTimeout(transaction);
        return;
      }
      transaction.state = "closing";
      this.enqueueTransactionOperation(transaction, () =>
        this.finishTransaction(transaction, "rollback")
      ).catch((error) => {
        console.error(`Failed to expire transaction ${transaction.id}: ${error.message}`);
      });
    }, this.transactionIdleTimeoutMs);
    transaction.timeout.unref?.();
  }

  clearTransactionTimeout(transaction) {
    if (transaction.timeout) clearTimeout(transaction.timeout);
    transaction.timeout = null;
  }

  async finishTransaction(transaction, action) {
    if (transaction.closed) return;
    try {
      await transaction.connection[action]();
    } finally {
      this.releaseTransaction(transaction);
    }
  }

  releaseTransaction(transaction) {
    this.clearTransactionTimeout(transaction);
    transaction.closed = true;
    transaction.state = "closed";
    if (this.transactions.get(transaction.id) === transaction) {
      this.transactions.delete(transaction.id);
    }
    transaction.connection.release();
  }

  async rollbackTransactions(siteId) {
    const transactions = [...this.transactions.values()].filter(
      (transaction) => siteId === undefined || transaction.siteId === siteId
    );
    const results = await Promise.allSettled(
      transactions.map((transaction) => {
        if (transaction.state === "active") {
          return this.rollbackTransaction(transaction.siteId, transaction.id);
        }
        return transaction.queue;
      })
    );
    for (const result of results) {
      if (result.status === "rejected") {
        console.error(`Failed to roll back transaction: ${result.reason.message}`);
      }
    }
  }
}

function transactionError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function redactSql(sql) {
  if (!sql) return "";
  return sql.replace(/\s+/g, " ").trim().slice(0, 300);
}

module.exports = { ConnectionManager };
