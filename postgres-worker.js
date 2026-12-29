"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const { Pool } = require("pg");

const HEADER_BYTES = 16;
const shared = workerData.shared;
const control = new Int32Array(shared, 0, 4);
const bytes = new Uint8Array(shared);

function write(value, state) {
  const output = Buffer.from(JSON.stringify(value));
  if (output.length > bytes.length - HEADER_BYTES) {
    Atomics.store(control, 1, 0);
    Atomics.store(control, 0, 3);
  } else {
    bytes.set(output, HEADER_BYTES);
    Atomics.store(control, 1, output.length);
    Atomics.store(control, 0, state);
  }
  Atomics.notify(control, 0);
}

// Neon may suspend its compute while idle. A single long-lived Client then
// becomes stale and cannot recover. Pool evicts idle sockets and reconnects
// on demand when the next request wakes the Neon compute.
const pool = new Pool({
  connectionString: workerData.connectionString,
  connectionTimeoutMillis: 20000,
  query_timeout: 25000,
  keepAlive: true,
  max: 1,
  idleTimeoutMillis: 5000,
  application_name: "social-media-chat-hub"
});

pool.on("error", error => {
  // pg.Pool removes failed idle clients; the next query can create a fresh one.
  console.warn("PostgreSQL idle connection closed:", error.message);
});

(async () => {
  try {
    await pool.query("SELECT 1");
    write({ ready: true }, 2);
    parentPort.on("message", async () => {
      try {
        const length = Atomics.load(control, 1);
        const request = JSON.parse(Buffer.from(bytes.subarray(HEADER_BYTES, HEADER_BYTES + length)).toString("utf8"));
        const result = await pool.query(request.sql, request.params?.length ? request.params : undefined);
        const finalResult = Array.isArray(result) ? result[result.length - 1] : result;
        const rows = (finalResult?.rows || []).map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [
          key,
          ["id", "user_id", "count", "auto_reply_enabled", "enabled", "is_starred", "is_archived"].includes(key) && typeof value === "string" && /^[0-9]+$/.test(value) ? Number(value) : value
        ])));
        write({ rows, rowCount: finalResult?.rowCount || 0, command: finalResult?.command || "" }, 1);
      } catch (error) {
        write({ error: error.message, code: error.code }, 3);
      }
    });
  } catch (error) {
    write({ error: error.message, code: error.code }, 3);
  }
})();
