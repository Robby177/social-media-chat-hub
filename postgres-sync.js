"use strict";
const { Worker } = require("node:worker_threads");
const path = require("node:path");

const BUFFER_BYTES = 16 * 1024 * 1024;
const HEADER_BYTES = 16;

class PostgresSync {
  constructor(connectionString) {
    if (!connectionString) throw new Error("DATABASE_URL is required.");
    this.shared = new SharedArrayBuffer(BUFFER_BYTES);
    this.control = new Int32Array(this.shared, 0, 4);
    this.bytes = new Uint8Array(this.shared);
    this.worker = new Worker(path.join(__dirname, "postgres-worker.js"), {
      workerData: { connectionString, shared: this.shared }
    });
    this.worker.on("error", error => { this.workerError = error; });
    const status = Atomics.wait(this.control, 0, 0, 30000);
    if (status === "timed-out" || Atomics.load(this.control, 0) !== 2) {
      const message = this.readResponse();
      throw new Error(message?.error || this.workerError?.message || "Could not connect to PostgreSQL.");
    }
  }

  readResponse() {
    const length = Atomics.load(this.control, 1);
    if (!length) return null;
    try { return JSON.parse(Buffer.from(this.bytes.subarray(HEADER_BYTES, HEADER_BYTES + length)).toString("utf8")); }
    catch { return { error: "Invalid response from PostgreSQL worker." }; }
  }

  request(payload) {
    if (this.workerError) throw this.workerError;
    const encoded = Buffer.from(JSON.stringify(payload));
    if (encoded.length > BUFFER_BYTES - HEADER_BYTES) throw new Error("Database request is too large.");
    Atomics.store(this.control, 0, 0);
    Atomics.store(this.control, 1, encoded.length);
    this.bytes.set(encoded, HEADER_BYTES);
    this.worker.postMessage("execute");
    const status = Atomics.wait(this.control, 0, 0, 30000);
    if (status === "timed-out") throw new Error("PostgreSQL query timed out.");
    const result = this.readResponse();
    if (Atomics.load(this.control, 0) === 3 || result?.error) {
      const error = new Error(result?.error || "PostgreSQL query failed.");
      if (result?.code) error.code = result.code;
      throw error;
    }
    return result || {};
  }

  prepare(sql) {
    const normalized = String(sql).replace(/\?/g, (_, offset) => "$" + ((String(sql).slice(0, offset).match(/\?/g) || []).length + 1));
    return {
      get: (...params) => this.request({ sql: normalized, params }).rows?.[0],
      all: (...params) => this.request({ sql: normalized, params }).rows || [],
      run: (...params) => {
        let statement = normalized;
        if (/^\\s*INSERT\\s+OR\\s+IGNORE\\s+/i.test(statement)) {
          statement = statement.replace(/^\\s*INSERT\\s+OR\\s+IGNORE\\s+/i, "INSERT ") + " ON CONFLICT DO NOTHING";
        }
        if (/^\\s*INSERT\\s+INTO\\s+(users|messages|reply_rules|channel_connections)\\b/i.test(statement) && !/\\bRETURNING\\b/i.test(statement)) {
          statement += " RETURNING id";
        }
        const result = this.request({ sql: statement, params });
        return { changes: result.rowCount || 0, lastInsertRowid: result.rows?.[0]?.id == null ? undefined : Number(result.rows[0].id) };
      }
    };
  }

  exec(sql) { return this.request({ sql: String(sql), params: [] }); }

  transaction(callback) {
    return (...args) => {
      this.exec("BEGIN");
      try {
        const result = callback(...args);
        this.exec("COMMIT");
        return result;
      } catch (error) {
        try { this.exec("ROLLBACK"); } catch {}
        throw error;
      }
    };
  }
}

module.exports = { PostgresSync };
