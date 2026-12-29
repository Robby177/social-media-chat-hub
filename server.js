require("dotenv").config();
const crypto = require("node:crypto");
const express = require("express");
const session = require("express-session");
const rateLimit = require("express-rate-limit");
const helmet = require("helmet");
const { PostgresSync } = require("./postgres-sync");
const OpenAI = require("openai");
const path = require("node:path");

const app = express();
const port = Number(process.env.PORT || 3000);
if (process.env.NODE_ENV === "production") {
  const sessionSecret = String(process.env.SESSION_SECRET || "");
  if (sessionSecret.length < 32 || sessionSecret === "development-only-change-me") {
    throw new Error("Production requires a unique SESSION_SECRET of at least 32 characters.");
  }
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required. Configure the Neon PostgreSQL connection string.");
const db = new PostgresSync(process.env.DATABASE_URL);

db.exec(String.raw`
  CREATE TABLE IF NOT EXISTS users (id BIGSERIAL PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, auto_reply_enabled BIGINT NOT NULL DEFAULT 0, ai_business_context TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active', suspension_reason TEXT NOT NULL DEFAULT '', suspended_at TEXT, created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP::text));
  CREATE TABLE IF NOT EXISTS messages (id BIGSERIAL PRIMARY KEY, user_id BIGINT REFERENCES users(id) ON DELETE CASCADE, platform TEXT NOT NULL, contact_id TEXT NOT NULL, contact_name TEXT, direction TEXT NOT NULL CHECK(direction IN ('inbound','outbound')), body TEXT NOT NULL, external_id TEXT, created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP::text));
  CREATE TABLE IF NOT EXISTS reply_rules (id BIGSERIAL PRIMARY KEY, user_id BIGINT REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, keywords TEXT NOT NULL, reply TEXT NOT NULL, platform TEXT NOT NULL DEFAULT 'all', enabled BIGINT NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP::text));
  CREATE TABLE IF NOT EXISTS processed_events (platform TEXT NOT NULL, external_id TEXT NOT NULL, processed_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP::text), PRIMARY KEY(platform, external_id));
  CREATE TABLE IF NOT EXISTS sessions (sid TEXT PRIMARY KEY, sess TEXT NOT NULL, expires_at BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS conversation_metadata (user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, platform TEXT NOT NULL, contact_id TEXT NOT NULL, is_starred BIGINT NOT NULL DEFAULT 0, is_archived BIGINT NOT NULL DEFAULT 0, notes TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP::text), PRIMARY KEY(user_id,platform,contact_id));
  CREATE TABLE IF NOT EXISTS channel_connections (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, platform TEXT NOT NULL, account_id TEXT NOT NULL, display_name TEXT NOT NULL, encrypted_token TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}', webhook_path TEXT, webhook_secret TEXT, status TEXT NOT NULL DEFAULT 'connected', created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP::text), UNIQUE(platform, account_id));
`);

class PostgresSessionStore extends session.Store {
  constructor(database) { super(); this.db = database; }
  get(sid, callback) {
    try {
      const row = this.db.prepare("SELECT sess,expires_at FROM sessions WHERE sid=?").get(sid);
      if (!row) return callback(null, null);
      if (row.expires_at <= Date.now()) { this.destroy(sid, () => {}); return callback(null, null); }
      callback(null, JSON.parse(row.sess));
    } catch (error) { callback(error); }
  }
  set(sid, sess, callback = () => {}) {
    try {
      const expires = sess.cookie?.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 12 * 60 * 60 * 1000;
      this.db.prepare("INSERT INTO sessions(sid,sess,expires_at) VALUES (?,?,?) ON CONFLICT(sid) DO UPDATE SET sess=excluded.sess,expires_at=excluded.expires_at")
        .run(sid, JSON.stringify(sess), expires);
      callback(null);
    } catch (error) { callback(error); }
  }
  destroy(sid, callback = () => {}) {
    try { this.db.prepare("DELETE FROM sessions WHERE sid=?").run(sid); callback(null); }
    catch (error) { callback(error); }
  }
  touch(sid, sess, callback = () => {}) {
    try {
      const expires = sess.cookie?.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 12 * 60 * 60 * 1000;
      this.db.prepare("UPDATE sessions SET expires_at=?,sess=? WHERE sid=?").run(expires, JSON.stringify(sess), sid);
      callback(null);
    } catch (error) { callback(error); }
  }
}
function addColumnIfMissing(table, column, definition) {
  const columns = db.prepare("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?").all(table);
  if (!columns.some(row => row.name === column)) db.exec("ALTER TABLE " + table + " ADD COLUMN " + column + " " + definition);
}
addColumnIfMissing("users", "auto_reply_enabled", "BIGINT NOT NULL DEFAULT 0");
addColumnIfMissing("users", "ai_business_context", "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing("users", "status", "TEXT NOT NULL DEFAULT 'active'");
addColumnIfMissing("users", "suspension_reason", "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing("users", "suspended_at", "TEXT");
addColumnIfMissing("messages", "user_id", "BIGINT REFERENCES users(id)");
addColumnIfMissing("reply_rules", "user_id", "BIGINT REFERENCES users(id)");
addColumnIfMissing("processed_events", "user_id", "BIGINT");
db.exec("CREATE INDEX IF NOT EXISTS idx_messages_user_time ON messages(user_id, created_at); CREATE INDEX IF NOT EXISTS idx_rules_user_platform ON reply_rules(user_id, platform, enabled); CREATE INDEX IF NOT EXISTS idx_connections_user ON channel_connections(user_id); CREATE UNIQUE INDEX IF NOT EXISTS idx_one_connection_per_platform_user ON channel_connections(user_id, platform);");

const scrypt = (password, salt) => crypto.scryptSync(password, salt, 64).toString("hex");
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  return salt + ":" + scrypt(password, salt);
}
function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || "").split(":");
  if (!salt || !hash) return false;
  const actual = Buffer.from(scrypt(password, salt), "hex");
  const expected = Buffer.from(hash, "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
function getEncryptionKey() {
  const raw = process.env.TOKEN_ENCRYPTION_KEY || "";
  if (/^[a-f0-9]{64}$/i.test(raw)) return Buffer.from(raw, "hex");
  try { const key = Buffer.from(raw, "base64"); return key.length === 32 ? key : null; } catch { return null; }
}
function encrypt(value) {
  const key = getEncryptionKey();
  if (!key) throw new Error("Account linking is not configured. Add a 32-byte TOKEN_ENCRYPTION_KEY.");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [iv.toString("base64"), cipher.getAuthTag().toString("base64"), ciphertext.toString("base64")].join(".");
}
function decrypt(value) {
  const key = getEncryptionKey();
  if (!key) throw new Error("TOKEN_ENCRYPTION_KEY is missing.");
  const [iv, tag, ciphertext] = String(value).split(".");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]).toString("utf8");
}
function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
function normalizeText(value) {
  return String(value || "").normalize("NFKC").toLocaleLowerCase().trim();
}
function publicConnection(row) {
  return { id: row.id, platform: row.platform, accountId: row.account_id, displayName: row.display_name, status: row.status, createdAt: row.created_at };
}
function getConnection(userId, platform, accountId) {
  return db.prepare("SELECT * FROM channel_connections WHERE user_id=? AND platform=? AND account_id=?").get(userId, platform, String(accountId));
}
function saveMessage(userId, platform, contactId, contactName, direction, body, externalId = null) {
  return db.prepare("INSERT INTO messages (user_id,platform,contact_id,contact_name,direction,body,external_id) VALUES (?,?,?,?,?,?,?)")
    .run(userId, platform, String(contactId), String(contactName || contactId), direction, String(body), externalId ? String(externalId) : null);
}
function claimInbound(userId, platform, contactId, contactName, body, externalId) {
  const id = externalId ? String(externalId) : null;
  const transaction = db.transaction(() => {
    if (id) {
      const claimed = db.prepare("INSERT OR IGNORE INTO processed_events (platform,external_id) VALUES (?,?)").run(String(userId) + ":" + platform, id);
      if (!claimed.changes) return false;
    }
    saveMessage(userId, platform, contactId, contactName, "inbound", body, id);
    return true;
  });
  return transaction();
}
function requireAuth(req, res, next) {
  if (!req.session?.userId) return res.status(401).json({ error: "Please sign in to continue." });
  const account = db.prepare("SELECT status FROM users WHERE id=?").get(req.session.userId);
  if (!account || account.status !== "active") return req.session.destroy(() => res.status(403).json({ error: "This account has been suspended. Contact the administrator." }));
  return next();
}

function requireAdmin(req, res, next) {
  const adminEmail = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  if (!req.session?.userId) return res.status(401).json({ error: "Administrator access required." });
  const account = db.prepare("SELECT email,status FROM users WHERE id=?").get(req.session.userId);
  const sessionEmail = String(account?.email || "").trim().toLowerCase();
  if (!account || account.status !== "active" || !adminEmail || sessionEmail !== adminEmail) {
    return res.status(403).json({ error: "Administrator access required." });
  }
  if (!req.session.adminReauthenticatedAt || Date.now() - req.session.adminReauthenticatedAt > 10 * 60 * 1000) {
    delete req.session.adminReauthenticatedAt;
    return res.status(401).json({ error: "Enter your administrator password to continue." });
  }
  return next();
}
function verifyMetaSignature(req) {
  const secret = process.env.META_APP_SECRET;
  if (!secret) return process.env.NODE_ENV !== "production";
  const signature = req.get("x-hub-signature-256") || "";
  if (!signature.startsWith("sha256=") || !req.rawBody) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(req.rawBody).digest("hex");
  return safeEqual(signature, expected);
}
async function providerJson(response, provider) {
  const raw = await response.text();
  let data = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch {}
  if (!response.ok || data.ok === false || data.error) {
    throw new Error(String(data.description || data.error?.message || provider + " request failed.").slice(0, 300));
  }
  return data;
}
async function telegramRequest(token, method, payload) {
  const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000)
  });
  return providerJson(response, "Telegram");
}
const graphVersion = process.env.META_GRAPH_VERSION || "v27.0";
async function metaRequest(url, token, options = {}) {
  const response = await fetch(url, { ...options, headers: { ...(options.headers || {}), authorization: "Bearer " + token }, signal: AbortSignal.timeout(15000) });
  return providerJson(response, "Meta");
}
async function sendReply(userId, platform, contactId, text) {
  const connection = db.prepare("SELECT * FROM channel_connections WHERE user_id=? AND platform=? ORDER BY id LIMIT 1").get(userId, platform);
  if (!connection) throw new Error("Connect a " + platform + " account before sending messages.");
  const token = decrypt(connection.encrypted_token);
  let externalId = null;
  if (platform === "telegram") {
    const data = await telegramRequest(token, "sendMessage", { chat_id: contactId, text });
    externalId = data.result?.message_id ? String(data.result.message_id) : null;
  } else if (platform === "messenger") {
    const data = await metaRequest("https://graph.facebook.com/" + graphVersion + "/me/messages", token, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ recipient: { id: contactId }, messaging_type: "RESPONSE", message: { text } })
    });
    externalId = data.message_id || null;
  } else if (platform === "instagram") {
    const meta = JSON.parse(connection.metadata_json || "{}");
    const data = await metaRequest("https://graph.instagram.com/" + graphVersion + "/" + meta.instagramUserId + "/messages", token, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ recipient: { id: contactId }, message: { text } })
    });
    externalId = data.message_id || null;
  } else if (platform === "whatsapp") {
    const meta = JSON.parse(connection.metadata_json || "{}");
    const data = await metaRequest("https://graph.facebook.com/" + graphVersion + "/" + meta.phoneNumberId + "/messages", token, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: contactId, type: "text", text: { preview_url: false, body: text } })
    });
    externalId = data.messages?.[0]?.id || null;
  } else throw new Error("Unsupported platform.");
  saveMessage(userId, platform, contactId, contactId, "outbound", text, externalId);
}
const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 20000, maxRetries: 1 }) : null;
const queues = new Map();
function keywordMatches(message, keyword) {
  const target = normalizeText(keyword).match(/[\p{L}\p{N}]+/gu) || [];
  const words = normalizeText(message).match(/[\p{L}\p{N}]+/gu) || [];
  if (!target.length || target.length > words.length) return false;
  for (let index = 0; index <= words.length - target.length; index += 1) {
    if (target.every((word, offset) => words[index + offset] === word)) return true;
  }
  return false;
}
function matchingRule(userId, platform, body) {
  return db.prepare("SELECT * FROM reply_rules WHERE user_id=? AND enabled=1 AND (platform='all' OR platform=?) ORDER BY id ASC")
    .all(userId, platform).find(rule => rule.keywords.split(",").some(word => keywordMatches(body, word))) || null;
}
async function aiReply(userId, platform, contactId) {
  if (!openai) return null;
  const history = db.prepare("SELECT direction,body FROM messages WHERE user_id=? AND platform=? AND contact_id=? ORDER BY id DESC LIMIT 12")
    .all(userId, platform, String(contactId)).reverse();
  const context = String(db.prepare("SELECT ai_business_context FROM users WHERE id=?").get(userId)?.ai_business_context || "").trim();
  const response = await openai.chat.completions.create({
    model: process.env.OPENAI_MODEL || "gpt-4o-mini", temperature: 0.25, max_tokens: 220,
    messages: [
      { role: "system", content: "You are a careful customer support assistant. Be concise and truthful. Do not invent prices, stock, policies, delivery times, or business facts. Never ask for passwords, OTPs, or payment-card details. If unsure, say a human teammate will confirm. Verified business information: " + (context || "Not provided; do not assume details.") },
      ...history.map(row => ({ role: row.direction === "inbound" ? "user" : "assistant", content: row.body }))
    ]
  });
  return response.choices?.[0]?.message?.content?.trim() || null;
}
async function processAutoReply(userId, platform, contactId, body) {
  if (process.env.AUTO_REPLY_ENABLED !== "true") return;
  const preferences = db.prepare("SELECT auto_reply_enabled FROM users WHERE id=?").get(userId);
  if (!preferences?.auto_reply_enabled) return;
  const key = userId + ":" + platform + ":" + contactId;
  const previous = queues.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(async () => {
    const rule = matchingRule(userId, platform, body);
    if (rule) return sendReply(userId, platform, contactId, rule.reply);
    if (openai) {
      const answer = await aiReply(userId, platform, contactId);
      if (answer) await sendReply(userId, platform, contactId, answer);
    }
  });
  queues.set(key, current);
  try { await current; } catch (error) { console.error("Auto reply failed:", error.message); }
  finally { if (queues.get(key) === current) queues.delete(key); }
}
async function handleInbound(userId, platform, contactId, contactName, body, externalId) {
  if (!contactId || !String(body || "").trim()) return;
  if (!claimInbound(userId, platform, contactId, contactName, body, externalId)) return;
  await processAutoReply(userId, platform, contactId, body);
}

app.set("trust proxy", process.env.TRUST_PROXY === "true" ? 1 : false);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "1mb", verify: (req, res, buffer) => { req.rawBody = Buffer.from(buffer); } }));
app.use(express.urlencoded({ extended: false, limit: "32kb" }));
app.use(session({
  store: new PostgresSessionStore(db),
  name: "smch.sid", secret: process.env.SESSION_SECRET || "development-only-change-me",
  resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 1000 * 60 * 60 * 12 }
}));
app.use("/api/login", rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false }));
app.use("/api/register", rateLimit({ windowMs: 60 * 60 * 1000, limit: 8, standardHeaders: true, legacyHeaders: false }));
app.use("/api", rateLimit({ windowMs: 60 * 1000, limit: 180, standardHeaders: true, legacyHeaders: false }));
app.use("/api", (req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
app.use("/api", (req, res, next) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
  const origin = req.get("origin");
  const fetchSite = String(req.get("sec-fetch-site") || "").toLowerCase();
  const requestHost = String(req.get("host") || "").toLowerCase();
  if (fetchSite === "cross-site") return res.status(403).json({ error: "Cross-site requests are not allowed." });
  if (origin) {
    try {
      const originUrl = new URL(origin);
      if (originUrl.host.toLowerCase() !== requestHost || !["http:", "https:"].includes(originUrl.protocol)) {
        return res.status(403).json({ error: "Request origin could not be verified." });
      }
    } catch {
      return res.status(403).json({ error: "Request origin could not be verified." });
    }
  }
  return next();
});
// Keep administrator assets private even if a copy is accidentally placed in /public.
app.use((req, res, next) => {
  const pathname = String(req.path || "").toLowerCase();
  if (/^\/admin(?:\.html)?\/?$/.test(pathname) || pathname.startsWith("/api/admin/")) {
    res.set({
      "X-Robots-Tag": "noindex, nofollow, noarchive",
      "Cache-Control": "no-store, private",
      "Pragma": "no-cache",
      "Referrer-Policy": "no-referrer"
    });
  }
  if (/^\/admin\.html\/?$/.test(pathname)) {
    return res.status(404).type("text").send("Not found");
  }
  next();
});
app.use(express.static(path.join(__dirname, "public")));

let owner = db.prepare("SELECT id FROM users ORDER BY id LIMIT 1").get();
if (!owner && process.env.DASHBOARD_PASSWORD) {
  const email = String(process.env.OWNER_EMAIL || "owner@localhost").trim().toLowerCase();
  const result = db.prepare("INSERT INTO users(email,password_hash) VALUES (?,?)").run(email, hashPassword(process.env.DASHBOARD_PASSWORD));
  owner = { id: Number(result.lastInsertRowid) };
}
if (owner) {
  db.prepare("UPDATE messages SET user_id=? WHERE user_id IS NULL").run(owner.id);
  db.prepare("UPDATE reply_rules SET user_id=? WHERE user_id IS NULL").run(owner.id);
}

async function sendSignupNotification(newUserEmail, userId) {
  const apiKey = String(process.env.RESEND_API_KEY || "").trim();
  const recipient = String(process.env.ADMIN_EMAIL || "").trim();
  const sender = String(process.env.NOTIFICATION_FROM_EMAIL || process.env.EMAIL_FROM || "").trim();
  if (!apiKey || !recipient || !sender) {
    console.warn("Signup notification not sent: configure RESEND_API_KEY, ADMIN_EMAIL and NOTIFICATION_FROM_EMAIL (or EMAIL_FROM).");
    return false;
  }
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
      body: JSON.stringify({
        from: sender,
        to: [recipient],
        subject: "New Social Hub account registration",
        html: "<div style='font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:24px'><h2>New user signed up</h2><p>A new account has been created on Social Hub.</p><p><strong>Email:</strong> " + newUserEmail.replace(/[&<>"]/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch])) + "</p><p><strong>User ID:</strong> " + Number(userId) + "</p><p><strong>Time:</strong> " + new Date().toISOString() + "</p><p>Review this account in your administrator portal.</p></div>",
        text: "New Social Hub account registration\nEmail: " + newUserEmail + "\nUser ID: " + Number(userId) + "\nTime: " + new Date().toISOString()
      }),
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      console.error("Signup notification delivery failed:", response.status, detail.slice(0, 300));
      return false;
    }
    return true;
  } catch (error) {
    console.error("Signup notification delivery failed:", error.message);
    return false;
  }
}

app.post("/api/register", (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ error: "Enter a valid email address." });
  if (password.length < 12 || password.length > 200) return res.status(400).json({ error: "Use a password between 12 and 200 characters." });
  try {
    const result = db.prepare("INSERT INTO users(email,password_hash) VALUES (?,?)").run(email, hashPassword(password));
    if (Number(result.lastInsertRowid) === 1) {
      db.prepare("UPDATE messages SET user_id=? WHERE user_id IS NULL").run(Number(result.lastInsertRowid));
      db.prepare("UPDATE reply_rules SET user_id=? WHERE user_id IS NULL").run(Number(result.lastInsertRowid));
    }
    req.session.regenerate(error => {
      if (error) return res.status(500).json({ error: "Could not create a secure session." });
      req.session.userId = Number(result.lastInsertRowid);
      req.session.email = email;
      req.session.save(saveError => { if (saveError) return res.status(500).json({ error: "Could not save your session." }); res.status(201).json({ ok: true, email }); void sendSignupNotification(email, Number(result.lastInsertRowid)); });
    });
  } catch (error) {
    if ((error.code === "23505" || String(error.code || "").includes("SQLITE_CONSTRAINT"))) return res.status(409).json({ error: "An account with this email already exists." });
    return res.status(500).json({ error: "Registration failed." });
  }
});
app.post("/api/login", (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  if (!email || email.length > 254 || password.length > 200) return res.status(401).json({ error: "Email or password is incorrect." });
  const user = db.prepare("SELECT * FROM users WHERE email=?").get(email);
  if (!user || user.status !== "active" || !verifyPassword(password, user.password_hash)) return res.status(401).json({ error: "Email or password is incorrect." });
  req.session.regenerate(error => {
    if (error) return res.status(500).json({ error: "Could not create a secure session." });
    req.session.userId = user.id;
    req.session.email = user.email;
    req.session.save(saveError => saveError ? res.status(500).json({ error: "Could not save your session." }) : res.json({ ok: true, email: user.email }));
  });
});
app.post("/api/logout", (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.get("/api/session", (req, res) => {
  if (!req.session?.userId) return res.json({ authenticated: false, email: null });
  const account = db.prepare("SELECT email,status FROM users WHERE id=?").get(req.session.userId);
  if (!account || account.status !== "active") {
    return req.session.destroy(() => res.json({ authenticated: false, email: null }));
  }
  res.json({ authenticated: true, email: account.email });
});
app.get("/health", (req, res) => res.status(200).json({ ok: true, service: "social-media-chat-hub" }));
app.get("/logout", (req, res) => {
  req.session.destroy(error => {
    res.clearCookie("smch.sid", { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production" });
    if (error) return res.status(500).send("Could not end the session. Please clear this site's cookies and try again.");
    return res.redirect("/");
  });
});
app.get("/admin-portal", (req, res) => {
  if (!req.session?.userId) return res.redirect("/");
  const adminEmail = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const account = db.prepare("SELECT email,status FROM users WHERE id=?").get(req.session.userId);
  const accountEmail = String(account?.email || "").trim().toLowerCase();
  if (!account || account.status !== "active") {
    return req.session.destroy(() => res.redirect("/"));
  }
  if (!adminEmail || accountEmail !== adminEmail) {
    return res.status(403).type("html").send("<!doctype html><html lang='en'><meta name='viewport' content='width=device-width,initial-scale=1'><title>Admin access required</title><body style='font-family:Arial,sans-serif;background:#f4f6fb;color:#172033;display:grid;min-height:100vh;place-items:center;margin:0;padding:20px;box-sizing:border-box'><main style='max-width:440px;background:white;padding:28px;border-radius:16px;box-shadow:0 8px 32px #17203318'><h2>Administrator access required</h2><p>The account currently signed in is not being recognized as the site administrator.</p><p><a href='/logout' style='display:inline-block;background:#172b58;color:white;padding:12px 18px;border-radius:8px;text-decoration:none;font-weight:bold'>Sign out and switch account</a></p><p><a href='/' style='color:#3155a6'>Return to sign in</a></p></main></body></html>");
  }
  delete req.session.adminReauthenticatedAt;
  req.session.save(error => {
    if (error) return res.status(500).send("Could not start secure administrator verification. Please refresh.");
    res.set({ "Cache-Control": "no-store, private", "X-Robots-Tag": "noindex, nofollow, noarchive", "Referrer-Policy": "no-referrer" });
    return res.sendFile(path.join(__dirname, "admin.html"));
  });
});
app.get("/admin", (req, res) => res.redirect(301, "/admin-portal"));
app.get("/api/admin/access", (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Sign in to your administrator account first." });
  const adminEmail = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const account = db.prepare("SELECT email,status FROM users WHERE id=?").get(req.session.userId);
  if (!account || account.status !== "active" || String(account.email || "").trim().toLowerCase() !== adminEmail) {
    return res.status(403).json({ error: "This account is not authorized as the administrator." });
  }
  const verified = Boolean(req.session.adminReauthenticatedAt && Date.now() - req.session.adminReauthenticatedAt <= 10 * 60 * 1000);
  res.set("Cache-Control", "no-store, private").json({ authorized: true, verified });
});
app.post("/api/admin/reauth", rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false }), (req, res) => {
  if (!req.session?.userId) return res.status(401).json({ error: "Sign in to your administrator account first." });
  const account = db.prepare("SELECT email,password_hash,status FROM users WHERE id=?").get(req.session.userId);
  const adminEmail = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  if (!account || account.status !== "active" || String(account.email || "").trim().toLowerCase() !== adminEmail) {
    return res.status(403).json({ error: "This account is not authorized as the administrator." });
  }
  const password = String(req.body?.password || "");
  if (!password || password.length > 200 || !verifyPassword(password, account.password_hash)) {
    return res.status(401).json({ error: "Administrator password is incorrect." });
  }
  req.session.adminReauthenticatedAt = Date.now();
  req.session.save(error => error ? res.status(500).json({ error: "Could not save administrator verification." }) : res.json({ ok: true }));
});
app.get("/api/admin/overview", requireAdmin, (req, res) => {
  const users = db.prepare("SELECT id,email,created_at,auto_reply_enabled,status,suspension_reason,suspended_at FROM users ORDER BY id DESC LIMIT 200").all();
  const channels = db.prepare("SELECT c.id,c.user_id,u.email,c.platform,c.display_name,c.status,c.created_at FROM channel_connections c JOIN users u ON u.id=c.user_id ORDER BY c.created_at DESC LIMIT 200").all();
  const totals = { users: db.prepare("SELECT COUNT(*) AS count FROM users").get().count, messages: db.prepare("SELECT COUNT(*) AS count FROM messages").get().count, inbound: db.prepare("SELECT COUNT(*) AS count FROM messages WHERE direction='inbound'").get().count, outbound: db.prepare("SELECT COUNT(*) AS count FROM messages WHERE direction='outbound'").get().count, channels: db.prepare("SELECT COUNT(*) AS count FROM channel_connections").get().count, activeAutomations: db.prepare("SELECT COUNT(*) AS count FROM users WHERE auto_reply_enabled=1").get().count, suspendedUsers: db.prepare("SELECT COUNT(*) AS count FROM users WHERE status='suspended'").get().count };
  const recentMessages = db.prepare("SELECT m.id,u.email,m.platform,m.direction,m.created_at FROM messages m LEFT JOIN users u ON u.id=m.user_id ORDER BY m.id DESC LIMIT 12").all();
  res.json({ totals, users, channels, recentMessages, adminEmail: String(process.env.ADMIN_EMAIL).trim().toLowerCase() });
});
app.post("/api/admin/users/:id/sign-out", requireAdmin, (req, res) => {
  const userId = Number(req.params.id);
  if (!Number.isSafeInteger(userId) || userId < 1) return res.status(400).json({ error: "Invalid user ID." });
  if (userId === Number(req.session.userId)) return res.status(400).json({ error: "You cannot sign yourself out from this action." });
  const user = db.prepare("SELECT id,email FROM users WHERE id=?").get(userId);
  if (!user) return res.status(404).json({ error: "User not found." });
  const sessions = db.prepare("SELECT sid,sess FROM sessions").all();
  const ids = sessions.filter(row => { try { return Number(JSON.parse(row.sess).userId) === userId; } catch { return false; } }).map(row => row.sid);
  db.transaction(() => ids.forEach(sid => db.prepare("DELETE FROM sessions WHERE sid=?").run(sid)))();
  res.json({ ok: true, email: user.email, signedOutSessions: ids.length });
});
app.patch("/api/admin/users/:id/status", requireAdmin, (req, res) => {
  const userId = Number(req.params.id), status = req.body?.status, reason = String(req.body?.reason || "").trim().slice(0, 500);
  if (!Number.isSafeInteger(userId) || userId < 1 || !["active", "suspended"].includes(status)) return res.status(400).json({ error: "Choose active or suspended and a valid user." });
  if (userId === Number(req.session.userId)) return res.status(400).json({ error: "You cannot suspend your own administrator account." });
  const user = db.prepare("SELECT id,email FROM users WHERE id=?").get(userId);
  if (!user) return res.status(404).json({ error: "User not found." });
  db.prepare("UPDATE users SET status=?,suspension_reason=?,suspended_at=? WHERE id=?").run(status, status === "suspended" ? (reason || "Account suspended by administrator.") : "", status === "suspended" ? new Date().toISOString() : null, userId);
  if (status === "suspended") {
    const sessions = db.prepare("SELECT sid,sess FROM sessions").all();
    const ids = sessions.filter(row => { try { return Number(JSON.parse(row.sess).userId) === userId; } catch { return false; } }).map(row => row.sid);
    db.transaction(() => ids.forEach(sid => db.prepare("DELETE FROM sessions WHERE sid=?").run(sid)))();
  }
  res.json({ ok: true, email: user.email, status });
});
app.get("/api/health", requireAuth, (req, res) => {
  const preferences = db.prepare("SELECT auto_reply_enabled FROM users WHERE id=?").get(req.session.userId);
  res.json({ ok: true, autoRepliesEnabled: Boolean(preferences?.auto_reply_enabled) && process.env.AUTO_REPLY_ENABLED === "true", userEnabled: Boolean(preferences?.auto_reply_enabled), masterEnabled: process.env.AUTO_REPLY_ENABLED === "true", aiConfigured: Boolean(openai) });
});
app.patch("/api/settings/automation", requireAuth, (req, res) => {
  if (typeof req.body?.enabled !== "boolean") return res.status(400).json({ error: "Enabled must be true or false." });
  db.prepare("UPDATE users SET auto_reply_enabled=? WHERE id=?").run(req.body.enabled ? 1 : 0, req.session.userId);
  res.json({ enabled: req.body.enabled, masterEnabled: process.env.AUTO_REPLY_ENABLED === "true" });
});
app.get("/api/settings/ai", requireAuth, (req, res) => {
  const row = db.prepare("SELECT ai_business_context FROM users WHERE id=?").get(req.session.userId);
  res.json({ businessContext: row?.ai_business_context || "" });
});
app.patch("/api/settings/ai", requireAuth, (req, res) => {
  const context = req.body?.businessContext;
  if (typeof context !== "string") return res.status(400).json({ error: "Business context must be text." });
  if (context.length > 6000) return res.status(400).json({ error: "Business context must be 6,000 characters or fewer." });
  db.prepare("UPDATE users SET ai_business_context=? WHERE id=?").run(context.trim(), req.session.userId);
  res.json({ ok: true });
});
app.get("/api/conversations/metadata", requireAuth, (req, res) => {
  const rows = db.prepare("SELECT platform,contact_id,is_starred,is_archived,notes,updated_at FROM conversation_metadata WHERE user_id=?").all(req.session.userId);
  res.json(rows.map(row => ({ platform: row.platform, contactId: row.contact_id, isStarred: Boolean(row.is_starred), isArchived: Boolean(row.is_archived), notes: row.notes, updatedAt: row.updated_at })));
});
app.patch("/api/conversations/:platform/:contactId", requireAuth, (req, res) => {
  const platform = String(req.params.platform || "");
  const contactId = String(req.params.contactId || "");
  if (!["telegram","whatsapp","messenger","instagram"].includes(platform) || !contactId || contactId.length > 200) return res.status(400).json({ error: "Invalid conversation." });
  const exists = db.prepare("SELECT 1 FROM messages WHERE user_id=? AND platform=? AND contact_id=? LIMIT 1").get(req.session.userId, platform, contactId);
  if (!exists) return res.status(404).json({ error: "Conversation not found." });
  const current = db.prepare("SELECT * FROM conversation_metadata WHERE user_id=? AND platform=? AND contact_id=?").get(req.session.userId, platform, contactId) || { is_starred: 0, is_archived: 0, notes: "" };
  const starred = typeof req.body?.isStarred === "boolean" ? (req.body.isStarred ? 1 : 0) : current.is_starred;
  const archived = typeof req.body?.isArchived === "boolean" ? (req.body.isArchived ? 1 : 0) : current.is_archived;
  const notes = typeof req.body?.notes === "string" ? req.body.notes.trim() : current.notes;
  if (notes.length > 2000) return res.status(400).json({ error: "Conversation notes must be 2,000 characters or fewer." });
  db.prepare("INSERT INTO conversation_metadata(user_id,platform,contact_id,is_starred,is_archived,notes,updated_at) VALUES (?,?,?,?,?,?,CURRENT_TIMESTAMP::text) ON CONFLICT(user_id,platform,contact_id) DO UPDATE SET is_starred=excluded.is_starred,is_archived=excluded.is_archived,notes=excluded.notes,updated_at=CURRENT_TIMESTAMP::text")
    .run(req.session.userId, platform, contactId, starred, archived, notes);
  res.json({ ok: true, isStarred: Boolean(starred), isArchived: Boolean(archived), notes });
});
app.get("/api/messages", requireAuth, (req, res) => {
  const rows = db.prepare("SELECT * FROM messages WHERE user_id=? ORDER BY id DESC LIMIT 300").all(req.session.userId);
  res.json(rows.reverse());
});
app.get("/api/reply-rules", requireAuth, (req, res) => res.json(db.prepare("SELECT * FROM reply_rules WHERE user_id=? ORDER BY id DESC").all(req.session.userId)));
app.post("/api/reply-rules", requireAuth, (req, res) => {
  const { name, keywords, reply, platform = "all" } = req.body || {};
  if (![name, keywords, reply].every(value => typeof value === "string" && value.trim())) return res.status(400).json({ error: "Enter a rule name, keywords and reply." });
  if (name.length > 100 || keywords.length > 1000 || reply.length > 4000) return res.status(400).json({ error: "One of the rule fields is too long." });
  if (!["all", "telegram", "whatsapp", "messenger", "instagram"].includes(platform)) return res.status(400).json({ error: "Unsupported channel." });
  const uniqueKeywords = new Map();
  for (const value of keywords.split(",").map(item => item.trim()).filter(Boolean)) {
    const key = normalizeText(value);
    if (key && !uniqueKeywords.has(key)) uniqueKeywords.set(key, value);
  }
  const clean = [...uniqueKeywords.values()].join(", ");
  if (!clean) return res.status(400).json({ error: "Enter at least one trigger keyword." });
  const result = db.prepare("INSERT INTO reply_rules(user_id,name,keywords,reply,platform) VALUES (?,?,?,?,?)").run(req.session.userId, name.trim(), clean, reply.trim(), platform);
  res.status(201).json(db.prepare("SELECT * FROM reply_rules WHERE id=? AND user_id=?").get(result.lastInsertRowid, req.session.userId));
});
app.patch("/api/reply-rules/:id", requireAuth, (req, res) => {
  const id = Number(req.params.id);
  const rule = db.prepare("SELECT * FROM reply_rules WHERE id=? AND user_id=?").get(id, req.session.userId);
  if (!rule) return res.status(404).json({ error: "Reply rule not found." });
  if (typeof req.body?.enabled !== "boolean") return res.status(400).json({ error: "Enabled must be true or false." });
  db.prepare("UPDATE reply_rules SET enabled=? WHERE id=? AND user_id=?").run(req.body.enabled ? 1 : 0, id, req.session.userId);
  res.json({ ok: true });
});
app.delete("/api/reply-rules/:id", requireAuth, (req, res) => {
  const result = db.prepare("DELETE FROM reply_rules WHERE id=? AND user_id=?").run(Number(req.params.id), req.session.userId);
  if (!result.changes) return res.status(404).json({ error: "Reply rule not found." });
  res.json({ ok: true });
});
app.post("/api/send", requireAuth, async (req, res) => {
  const { platform, contactId, text } = req.body || {};
  if (!["telegram", "whatsapp", "messenger", "instagram"].includes(platform) || !contactId || typeof text !== "string" || !text.trim()) return res.status(400).json({ error: "Choose a channel and enter a message." });
  if (text.length > 4000) return res.status(400).json({ error: "Message is too long." });
  try { await sendReply(req.session.userId, platform, String(contactId), text.trim()); res.json({ ok: true }); }
  catch (error) { res.status(502).json({ error: error.message }); }
});

app.get("/api/connections", requireAuth, (req, res) => {
  const rows = db.prepare("SELECT * FROM channel_connections WHERE user_id=? ORDER BY created_at DESC").all(req.session.userId);
  res.json(rows.map(publicConnection));
});
app.post("/api/connections/telegram", requireAuth, async (req, res) => {
  const token = String(req.body?.token || "").trim();
  if (!token || token.length > 300) return res.status(400).json({ error: "Enter a valid Telegram bot token." });
  try {
    const me = await telegramRequest(token, "getMe", {});
    if (!me.result?.id) throw new Error("Telegram did not return a bot identity.");
    const alreadyConnected = db.prepare("SELECT user_id FROM channel_connections WHERE platform=? AND account_id=?").get("telegram", String(me.result.id));
    if (alreadyConnected) throw new Error("This Telegram bot is already connected to a Social Hub workspace.");
    const userHasBot = db.prepare("SELECT id FROM channel_connections WHERE user_id=? AND platform=?").get(req.session.userId, "telegram");
    if (userHasBot) throw new Error("Disconnect your existing Telegram bot before connecting another one.");
    const webhookPath = crypto.randomBytes(18).toString("hex");
    const webhookSecret = crypto.randomBytes(24).toString("hex");
    const base = String(process.env.APP_BASE_URL || "").replace(/\/+$/, "");
    if (!base.startsWith("https://")) throw new Error("Set APP_BASE_URL to your public HTTPS website address before connecting Telegram.");
    const encryptedToken = encrypt(token);
    await telegramRequest(token, "setWebhook", { url: base + "/webhooks/telegram/" + webhookPath, secret_token: webhookSecret, allowed_updates: ["message"] });
    db.prepare("INSERT INTO channel_connections(user_id,platform,account_id,display_name,encrypted_token,webhook_path,webhook_secret) VALUES (?,?,?,?,?,?,?)")
      .run(req.session.userId, "telegram", String(me.result.id), "@" + (me.result.username || me.result.first_name || "Telegram bot"), encryptedToken, webhookPath, webhookSecret);
    res.status(201).json({ ok: true, connection: { platform: "telegram", displayName: "@" + (me.result.username || me.result.first_name || "Telegram bot") } });
  } catch (error) { res.status(400).json({ error: error.message }); }
});
app.get("/api/meta/embedded-signup-config", requireAuth, (req, res) => {
  const appId = String(process.env.META_APP_ID || "").trim();
  const configId = String(process.env.META_EMBEDDED_SIGNUP_CONFIG_ID || "").trim();
  if (!/^\\d{5,30}$/.test(appId) || !/^\\d{5,30}$/.test(configId)) {
    return res.status(503).json({ error: "WhatsApp one-click setup is not configured yet. The site administrator must add the Meta App ID and Embedded Signup Configuration ID." });
  }
  res.set("Cache-Control", "no-store");
  res.json({ appId, configId });
});
app.post("/api/connections/whatsapp/embedded", requireAuth, async (req, res) => {
  const code = String(req.body?.code || "").trim();
  const phoneNumberId = String(req.body?.phoneNumberId || "").trim();
  const wabaId = String(req.body?.wabaId || "").trim();
  const appId = String(process.env.META_APP_ID || "").trim();
  const appSecret = String(process.env.META_APP_SECRET || "").trim();
  if (!code || code.length > 10000 || !/^\\d{5,30}$/.test(phoneNumberId) || !/^\\d{5,30}$/.test(wabaId)) {
    return res.status(400).json({ error: "Meta did not return complete WhatsApp account details. Please try connecting again." });
  }
  if (!/^\\d{5,30}$/.test(appId) || !appSecret) {
    return res.status(503).json({ error: "Meta Embedded Signup is not fully configured on this site yet." });
  }
  try {
    const exchangeUrl = "https://graph.facebook.com/" + graphVersion + "/oauth/access_token?client_id=" + encodeURIComponent(appId) + "&client_secret=" + encodeURIComponent(appSecret) + "&code=" + encodeURIComponent(code);
    const tokenData = await providerJson(await fetch(exchangeUrl, { signal: AbortSignal.timeout(15000) }), "Meta");
    const token = String(tokenData.access_token || "");
    if (!token || token.length > 10000) throw new Error("Meta did not return a valid connection token.");
    const phone = await metaRequest("https://graph.facebook.com/" + graphVersion + "/" + encodeURIComponent(phoneNumberId) + "?fields=id,display_phone_number,verified_name,whatsapp_business_account", token);
    const actualWabaId = String(phone.whatsapp_business_account?.id || "");
    if (String(phone.id) !== phoneNumberId || actualWabaId !== wabaId) throw new Error("The WhatsApp account details returned by Meta did not match. Please repeat setup and select the correct business.");
    const displayName = phone.verified_name || phone.display_phone_number || "WhatsApp Business";
    await metaRequest("https://graph.facebook.com/" + graphVersion + "/" + encodeURIComponent(wabaId) + "/subscribed_apps", token, { method: "POST" });
    db.prepare("INSERT INTO channel_connections(user_id,platform,account_id,display_name,encrypted_token,metadata_json) VALUES (?,?,?,?,?,?)")
      .run(req.session.userId, "whatsapp", phoneNumberId, displayName, encrypt(token), JSON.stringify({ phoneNumberId, wabaId, displayPhoneNumber: phone.display_phone_number || "" }));
    res.status(201).json({ ok: true, connection: { platform: "whatsapp", displayName } });
  } catch (error) {
    if (error.code === "23505" || String(error.code || "").includes("SQLITE_CONSTRAINT")) return res.status(409).json({ error: "This WhatsApp account is already connected to a Social Hub workspace." });
    console.warn("WhatsApp Embedded Signup failed:", error.message);
    res.status(400).json({ error: error.message });
  }
});
app.post("/api/connections/meta", requireAuth, async (req, res) => {
  const platform = String(req.body?.platform || "");
  const token = String(req.body?.token || "").trim();
  const phoneNumberId = String(req.body?.phoneNumberId || "").trim();
  const suppliedWabaId = String(req.body?.wabaId || "").trim();
  if (!["messenger", "whatsapp"].includes(platform) || !token) return res.status(400).json({ error: "Choose Messenger or WhatsApp and provide its access token." });
  try {
    let accountId, displayName, metadata = {};
    if (platform === "messenger") {
      const me = await metaRequest("https://graph.facebook.com/" + graphVersion + "/me?fields=id,name", token);
      if (!me.id) throw new Error("Meta did not return a Page identity. Use a Page access token.");
      accountId = String(me.id); displayName = me.name || "Facebook Page";
      metadata.pageId = accountId;
      await metaRequest("https://graph.facebook.com/" + graphVersion + "/" + encodeURIComponent(accountId) + "/subscribed_apps?subscribed_fields=messages", token, { method: "POST" });
    } else {
      if (!phoneNumberId) throw new Error("Enter your WhatsApp Phone Number ID.");
      const phone = await metaRequest("https://graph.facebook.com/" + graphVersion + "/" + encodeURIComponent(phoneNumberId) + "?fields=id,display_phone_number,verified_name,whatsapp_business_account", token);
      accountId = String(phone.id); displayName = phone.verified_name || phone.display_phone_number || "WhatsApp Business";
      metadata.phoneNumberId = accountId;
      metadata.wabaId = phone.whatsapp_business_account?.id || suppliedWabaId;
      if (!metadata.wabaId || !/^\d{5,30}$/.test(metadata.wabaId)) throw new Error("Enter your WhatsApp Business Account ID (WABA ID).");
      const waba = await metaRequest("https://graph.facebook.com/" + graphVersion + "/" + encodeURIComponent(metadata.wabaId) + "?fields=id", token);
      if (String(waba.id) !== String(metadata.wabaId)) throw new Error("The WhatsApp Business Account ID does not match this access token.");
      await metaRequest("https://graph.facebook.com/" + graphVersion + "/" + encodeURIComponent(metadata.wabaId) + "/subscribed_apps", token, { method: "POST" });
    }
    db.prepare("INSERT INTO channel_connections(user_id,platform,account_id,display_name,encrypted_token,metadata_json) VALUES (?,?,?,?,?,?)")
      .run(req.session.userId, platform, accountId, displayName, encrypt(token), JSON.stringify(metadata));
    res.status(201).json({ ok: true, connection: { platform, displayName } });
  } catch (error) {
    if ((error.code === "23505" || String(error.code || "").includes("SQLITE_CONSTRAINT"))) return res.status(409).json({ error: "This provider account is already connected to a workspace." });
    res.status(400).json({ error: error.message });
  }
});
app.post("/api/connections/instagram", requireAuth, async (req, res) => {
  const token = String(req.body?.token || "").trim();
  const instagramUserId = String(req.body?.instagramUserId || "").trim();
  if (!token || token.length > 500 || !/^\d{5,30}$/.test(instagramUserId)) {
    return res.status(400).json({ error: "Enter your Instagram professional account ID and its Instagram access token." });
  }
  try {
    const profile = await metaRequest("https://graph.instagram.com/" + graphVersion + "/me?fields=user_id,username", token);
    const verifiedInstagramId = String(profile.user_id || profile.id || "");
    if (verifiedInstagramId !== instagramUserId) throw new Error("The Instagram account ID does not match the token.");
    db.prepare("INSERT INTO channel_connections(user_id,platform,account_id,display_name,encrypted_token,metadata_json) VALUES (?,?,?,?,?,?)")
      .run(req.session.userId, "instagram", instagramUserId, "@" + (profile.username || instagramUserId), encrypt(token), JSON.stringify({ instagramUserId }));
    res.status(201).json({ ok: true, connection: { platform: "instagram", displayName: "@" + (profile.username || instagramUserId) } });
  } catch (error) {
    if ((error.code === "23505" || String(error.code || "").includes("SQLITE_CONSTRAINT"))) return res.status(409).json({ error: "This Instagram account is already connected to a workspace." });
    res.status(400).json({ error: error.message });
  }
});
app.delete("/api/connections/:id", requireAuth, async (req, res) => {
  const row = db.prepare("SELECT * FROM channel_connections WHERE id=? AND user_id=?").get(Number(req.params.id), req.session.userId);
  if (!row) return res.status(404).json({ error: "Connection not found." });
  if (row.platform === "telegram") {
    try { await telegramRequest(decrypt(row.encrypted_token), "deleteWebhook", { drop_pending_updates: false }); } catch (error) { console.warn("Telegram webhook removal failed:", error.message); }
  }
  db.prepare("DELETE FROM channel_connections WHERE id=? AND user_id=?").run(row.id, req.session.userId);
  res.json({ ok: true });
});

app.get("/webhooks/meta", (req, res) => {
  const verifyToken = process.env.META_VERIFY_TOKEN;
  if (!verifyToken || req.query["hub.mode"] !== "subscribe" || !safeEqual(req.query["hub.verify_token"], verifyToken)) return res.sendStatus(403);
  res.status(200).send(String(req.query["hub.challenge"] || ""));
});
app.post("/webhooks/meta", (req, res) => {
  if (!verifyMetaSignature(req)) return res.sendStatus(401);
  res.sendStatus(200);
  setImmediate(async () => {
    try {
      for (const entry of req.body?.entry || []) {
        for (const event of entry.messaging || []) {
          if (event.message?.text && !event.message.is_echo && event.sender?.id) {
            const platform = req.body?.object === "instagram" ? "instagram" : "messenger";
            const connection = db.prepare("SELECT * FROM channel_connections WHERE platform=? AND account_id=?").get(platform, String(entry.id));
            if (connection) await handleInbound(connection.user_id, platform, event.sender.id, event.sender.id, event.message.text, event.message.mid);
          }
        }
        for (const change of entry.changes || []) {
          for (const message of change.value?.messages || []) {
            const phoneId = String(change.value?.metadata?.phone_number_id || "");
            const connection = db.prepare("SELECT * FROM channel_connections WHERE platform='whatsapp' AND account_id=?").get(phoneId);
            if (connection && message.type === "text" && message.from) {
              await handleInbound(connection.user_id, "whatsapp", message.from, message.from, message.text?.body || "", message.id);
            }
          }
        }
      }
    } catch (error) { console.error("Meta webhook processing failed:", error.message); }
  });
});
app.post("/webhooks/telegram/:key", async (req, res) => {
  const connection = db.prepare("SELECT * FROM channel_connections WHERE platform='telegram' AND webhook_path=?").get(req.params.key);
  if (!connection || !safeEqual(req.get("x-telegram-bot-api-secret-token"), connection.webhook_secret)) return res.sendStatus(401);
  res.sendStatus(200);
  setImmediate(async () => {
    const message = req.body?.message || req.body?.edited_message;
    if (message?.text && message.chat?.id) {
      const name = [message.from?.first_name, message.from?.last_name].filter(Boolean).join(" ") || String(message.chat.id);
      try { await handleInbound(connection.user_id, "telegram", String(message.chat.id), name, message.text, String(message.message_id)); }
      catch (error) { console.error("Telegram webhook processing failed:", error.message); }
    }
  });
});
app.use((error, req, res, next) => {
  console.error("Request error:", error.message);
  if (res.headersSent) return next(error);
  res.status(error.status || 400).json({ error: "The request could not be processed." });
});
app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

if (process.env.NODE_ENV === "production") {
  const missing = ["SESSION_SECRET", "DATABASE_URL"].filter(key => !process.env[key] || process.env[key].length < 32);
  if (missing.length) throw new Error("Production startup blocked: configure a SESSION_SECRET of at least 32 characters.");
  if (!getEncryptionKey()) throw new Error("Production startup blocked: configure TOKEN_ENCRYPTION_KEY with exactly 32 random bytes.");
}
app.listen(port, () => {
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(Date.now());
  console.log("Social Media Chat Hub listening on port " + port);
});
