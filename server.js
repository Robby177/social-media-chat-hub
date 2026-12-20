require("dotenv").config();
const crypto = require("node:crypto");
const express = require("express");
const session = require("express-session");
const rateLimit = require("express-rate-limit");
const helmet = require("helmet");
const Database = require("better-sqlite3");
const OpenAI = require("openai");
const path = require("path");

const app = express();
const port = Number(process.env.PORT || 3000);
const db = new Database(process.env.DATABASE_PATH || "messages.db");
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");
db.exec(\`
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    platform TEXT NOT NULL,
    contact_id TEXT NOT NULL,
    contact_name TEXT,
    direction TEXT NOT NULL CHECK(direction IN ('inbound','outbound')),
    body TEXT NOT NULL,
    external_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS reply_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    keywords TEXT NOT NULL,
    reply TEXT NOT NULL,
    platform TEXT NOT NULL DEFAULT 'all',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS processed_events (
    platform TEXT NOT NULL,
    external_id TEXT NOT NULL,
    processed_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY(platform, external_id)
  );
\`);
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS channel_connections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    platform TEXT NOT NULL,
    display_name TEXT NOT NULL,
    encrypted_token TEXT,
    webhook_key TEXT UNIQUE,
    status TEXT NOT NULL DEFAULT 'connected',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(user_id, platform, display_name)
  );
`);
function addColumnIfMissing(table, column, definition) {
  const columns = db.prepare("PRAGMA table_info(" + table + ")").all();
  if (!columns.some(item => item.name === column)) db.exec("ALTER TABLE " + table + " ADD COLUMN " + column + " " + definition);
}
addColumnIfMissing("messages", "user_id", "INTEGER REFERENCES users(id)");
addColumnIfMissing("reply_rules", "user_id", "INTEGER REFERENCES users(id)");
addColumnIfMissing("processed_events", "user_id", "INTEGER");
const scrypt = (password, salt) => crypto.scryptSync(password, salt, 64).toString("hex");
function makePasswordHash(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  return salt + ":" + scrypt(password, salt);
}
function checkPassword(password, stored) {
  const [salt, hash] = String(stored || "").split(":");
  if (!salt || !hash) return false;
  const actual = Buffer.from(scrypt(password, salt), "hex");
  const expected = Buffer.from(hash, "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
function encryptionKey() {
  const raw = process.env.TOKEN_ENCRYPTION_KEY || "";
  if (/^[a-f0-9]{64}$/i.test(raw)) return Buffer.from(raw, "hex");
  try { const key = Buffer.from(raw, "base64"); return key.length === 32 ? key : null; } catch { return null; }
}
function encryptSecret(value) {
  const key = encryptionKey();
  if (!key) throw new Error("Set TOKEN_ENCRYPTION_KEY to a 32-byte hex or base64 key before connecting accounts.");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [iv.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(".");
}
function decryptSecret(value) {
  const key = encryptionKey();
  if (!key) throw new Error("TOKEN_ENCRYPTION_KEY is not configured.");
  const [iv, tag, encrypted] = String(value).split(".");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(encrypted, "base64")), decipher.final()]).toString("utf8");
}
let ownerUser = db.prepare("SELECT id FROM users ORDER BY id LIMIT 1").get();
if (!ownerUser && process.env.DASHBOARD_PASSWORD) {
  const email = (process.env.OWNER_EMAIL || "owner@localhost").toLowerCase();
  const result = db.prepare("INSERT INTO users (email,password_hash) VALUES (?,?)").run(email, makePasswordHash(process.env.DASHBOARD_PASSWORD));
  ownerUser = { id: Number(result.lastInsertRowid) };
}
if (ownerUser) {
  db.prepare("UPDATE messages SET user_id=? WHERE user_id IS NULL").run(ownerUser.id);
  db.prepare("UPDATE reply_rules SET user_id=? WHERE user_id IS NULL").run(ownerUser.id);
}


const insertMessage = db.prepare(
  "INSERT INTO messages (platform, contact_id, contact_name, direction, body, external_id, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)"
);
const listRules = db.prepare("SELECT * FROM reply_rules ORDER BY id DESC");
const findRules = db.prepare(
  "SELECT * FROM reply_rules WHERE enabled=1 AND (platform='all' OR platform=?) ORDER BY id ASC"
);
const claimEvent = db.prepare("INSERT OR IGNORE INTO processed_events (platform, external_id) VALUES (?, ?)");
const acceptInboundTransaction = db.transaction((platform, contactId, contactName, body, id, userId) => {
  if (id) {
    const claimed = claimEvent.run(String(userId) + ":" + platform, id);
    if (claimed.changes === 0) return false;
  }
  saveMessage(platform, contactId, contactName, "inbound", body, id, userId);
  return true;
});
const openai = process.env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 20000, maxRetries: 1 })
  : null;
const conversationQueues = new Map();

app.set("trust proxy", process.env.TRUST_PROXY === "true" ? 1 : false);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({
  limit: "1mb",
  verify: (req, res, buffer) => { req.rawBody = Buffer.from(buffer); }
}));
app.use(express.urlencoded({ extended: false, limit: "32kb" }));
app.use(session({
  name: "smch.sid",
  secret: process.env.SESSION_SECRET || "development-only-change-me",
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 1000 * 60 * 60 * 12
  }
}));
app.use("/api/login", rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false }));
app.use("/api", rateLimit({ windowMs: 60 * 1000, limit: 180, standardHeaders: true, legacyHeaders: false }));
app.use(express.static(path.join(__dirname, "public")));

function requireAuth(req, res, next) {
  if (req.session?.userId) return next();
  return res.status(401).json({ error: "Please sign in." });
}
function saveMessage(platform, contactId, contactName, direction, body, externalId = null, userId = ownerUser?.id || null) {
  return insertMessage.run(
    platform, String(contactId), String(contactName || contactId), direction, String(body), externalId ? String(externalId) : null, userId
  );
}
function normalizeText(value) {
  return String(value || "").normalize("NFKC").toLocaleLowerCase().trim();
}
function validPlatform(platform) {
  return ["telegram", "whatsapp", "messenger"].includes(platform);
}
function safeEqualText(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
function verifyMetaSignature(req) {
  const secret = process.env.META_APP_SECRET;
  if (!secret) return process.env.NODE_ENV !== "production";
  const signature = req.get("x-hub-signature-256") || "";
  if (!signature.startsWith("sha256=") || !req.rawBody) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(req.rawBody).digest("hex");
  return safeEqualText(signature, expected);
}
function verifyTelegramSecret(req) {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  return !secret || safeEqualText(req.get("x-telegram-bot-api-secret-token"), secret);
}
async function parseProviderResponse(response, provider) {
  const raw = await response.text();
  let data = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch {}
  if (!response.ok || data.ok === false || data.error) {
    const message = data.description || data.error?.message || raw || provider + " request failed.";
    throw new Error(String(message).slice(0, 500));
  }
  return data;
}
async function sendTelegram(chatId, text) {
  if (!process.env.TELEGRAM_BOT_TOKEN) throw new Error("Telegram is not configured.");
  const response = await fetch(
    "https://api.telegram.org/bot" + process.env.TELEGRAM_BOT_TOKEN + "/sendMessage",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
      signal: AbortSignal.timeout(15000)
    }
  );
  const data = await parseProviderResponse(response, "Telegram");
  return data.result?.message_id ? String(data.result.message_id) : null;
}
async function sendMeta(recipientId, text, product = "messenger") {
  const token = product === "whatsapp"
    ? (process.env.WHATSAPP_ACCESS_TOKEN || process.env.META_PAGE_ACCESS_TOKEN)
    : process.env.META_PAGE_ACCESS_TOKEN;
  if (!token) throw new Error(product + " messaging is not configured.");
  if (product === "whatsapp" && !process.env.META_PHONE_NUMBER_ID) {
    throw new Error("META_PHONE_NUMBER_ID is missing.");
  }
  const url = product === "whatsapp"
    ? "https://graph.facebook.com/" + (process.env.META_GRAPH_VERSION || "v21.0") + "/" + process.env.META_PHONE_NUMBER_ID + "/messages"
    : "https://graph.facebook.com/" + (process.env.META_GRAPH_VERSION || "v21.0") + "/me/messages";
  const payload = product === "whatsapp"
    ? { messaging_product: "whatsapp", recipient_type: "individual", to: recipientId, type: "text", text: { preview_url: false, body: text } }
    : { recipient: { id: recipientId }, messaging_type: "RESPONSE", message: { text } };
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000)
  });
  const data = await parseProviderResponse(response, product === "whatsapp" ? "WhatsApp" : "Messenger");
  return data.message_id || data.messages?.[0]?.id || null;
}
async function deliverReply(platform, contactId, reply, userId = ownerUser?.id) {
  if (!validPlatform(platform)) throw new Error("Unsupported reply platform: " + platform);
  const text = String(reply || "").trim();
  if (!text) throw new Error("Reply text is empty.");
  let externalId;
  if (platform === "telegram") externalId = await sendTelegram(contactId, text);
  else if (platform === "whatsapp") externalId = await sendMeta(contactId, text, "whatsapp");
  else externalId = await sendMeta(contactId, text, "messenger");
  saveMessage(platform, contactId, contactId, "outbound", text, externalId, userId);
}
function findMatchingRule(platform, body, userId = ownerUser?.id) {
  const normalized = normalizeText(body);
  if (!normalized) return null;
  return db.prepare("SELECT * FROM reply_rules WHERE user_id=? AND enabled=1 AND (platform='all' OR platform=?) ORDER BY id ASC").all(userId, platform).find(rule =>
    String(rule.keywords || "").split(",")
      .map(normalizeText)
      .filter(Boolean)
      .some(keyword => normalized.includes(keyword))
  ) || null;
}
async function generateAIReply(platform, contactId, userId = ownerUser?.id) {
  if (!openai) return null;
  const history = db.prepare(
    "SELECT direction, body FROM messages WHERE user_id=? AND platform=? AND contact_id=? ORDER BY id DESC LIMIT 12"
  ).all(userId, platform, String(contactId)).reverse();
  const businessContext = String(process.env.AI_BUSINESS_CONTEXT || "").trim();
  const systemPrompt = [
    "You are a careful customer-support assistant replying to a customer on " + platform + ".",
    "Be concise, friendly, and truthful. Never invent prices, stock, delivery dates, opening hours, policies, or business details.",
    "If information is missing, ask one short clarifying question or say a human teammate will confirm.",
    "Never request passwords, one-time codes, full payment-card details, or private authentication data.",
    "Do not claim that an order, refund, booking, or payment has been completed unless the conversation explicitly confirms it.",
    "If a human is needed, say so clearly.",
    businessContext ? "Verified business information:\n" + businessContext : "No verified business profile has been supplied. Do not assume what the business sells."
  ].join("\n\n");
  const completion = await openai.chat.completions.create({
    model: process.env.OPENAI_MODEL || "gpt-4o-mini",
    temperature: 0.3,
    max_tokens: 250,
    messages: [
      { role: "system", content: systemPrompt },
      ...history.map(item => ({
        role: item.direction === "inbound" ? "user" : "assistant",
        content: item.body
      }))
    ]
  });
  return completion.choices?.[0]?.message?.content?.trim() || null;
}
async function processAutoReply(platform, contactId, body, userId = ownerUser?.id) {
  if (process.env.AUTO_REPLY_ENABLED !== "true") return;
  const queueKey = platform + ":" + String(contactId);
  const previous = conversationQueues.get(queueKey) || Promise.resolve();
  const current = previous.catch(() => {}).then(async () => {
    const rule = findMatchingRule(platform, body, userId);
    if (rule) {
      await deliverReply(platform, contactId, rule.reply, userId);
      return;
    }
    if (!openai) return;
    try {
      const reply = await generateAIReply(platform, contactId, userId);
      if (reply) await deliverReply(platform, contactId, reply, userId);
    } catch (error) {
      console.error("AI auto-reply failed (" + platform + "):", error.message);
    }
  });
  conversationQueues.set(queueKey, current);
  try { await current; }
  finally { if (conversationQueues.get(queueKey) === current) conversationQueues.delete(queueKey); }
}
function acceptInbound(platform, contactId, contactName, body, externalId, userId = ownerUser?.id) {
  const id = externalId ? String(externalId) : null;
  // Claim the provider event and persist the inbound message atomically. If SQLite
  // fails, the event claim rolls back so the provider's retry can be processed.
  return acceptInboundTransaction(platform, contactId, contactName, body, id, userId);
}
async function handleInbound(platform, contactId, contactName, body, externalId, userId = ownerUser?.id) {
  if (!contactId || !String(body || "").trim()) return;
  try {
    if (!acceptInbound(platform, contactId, contactName, body, externalId)) return;
    await processAutoReply(platform, contactId, body);
  } catch (error) {
    console.error("Inbound " + platform + " processing failed:", error.message);
  }
}


app.post("/api/register", (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ error: "Enter a valid email address." });
  if (password.length < 12 || password.length > 200) return res.status(400).json({ error: "Password must be at least 12 characters." });
  try {
    const result = db.prepare("INSERT INTO users (email,password_hash) VALUES (?,?)").run(email, makePasswordHash(password));
    req.session.regenerate(error => {
      if (error) return res.status(500).json({ error: "Could not create a secure session." });
      req.session.userId = Number(result.lastInsertRowid);
      req.session.email = email;
      req.session.save(saveError => saveError ? res.status(500).json({ error: "Could not save session." }) : res.status(201).json({ ok: true, email }));
    });
  } catch (error) {
    if (String(error.code).includes("SQLITE_CONSTRAINT")) return res.status(409).json({ error: "An account with this email already exists." });
    return res.status(500).json({ error: "Registration failed." });
  }
});
app.post("/api/login", (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  const user = db.prepare("SELECT * FROM users WHERE email=?").get(email);
  if (!user || !checkPassword(password, user.password_hash)) return res.status(401).json({ error: "Email or password is incorrect." });
  req.session.regenerate(error => {
    if (error) return res.status(500).json({ error: "Could not create a secure session." });
    req.session.userId = user.id;
    req.session.email = user.email;
    req.session.save(saveError => saveError ? res.status(500).json({ error: "Could not save your session." }) : res.json({ ok: true, email: user.email }));
  });
});
app.post("/api/logout", (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.get("/api/session", (req, res) => res.json({ authenticated: Boolean(req.session?.userId), email: req.session?.email || null }));
app.get("/api/messages", requireAuth, (req, res) => {
  const rows = db.prepare("SELECT * FROM messages WHERE user_id=? ORDER BY id DESC LIMIT 250").all(req.session.userId);
  res.json(rows.reverse());
});
app.get("/api/reply-rules", requireAuth, (req, res) => res.json(db.prepare("SELECT * FROM reply_rules WHERE user_id=? ORDER BY id DESC").all(req.session.userId)));
app.post("/api/reply-rules", requireAuth, (req, res) => {
  const { name, keywords, reply, platform = "all" } = req.body || {};
  if (typeof name !== "string" || typeof keywords !== "string" || typeof reply !== "string" ||
      !name.trim() || !keywords.trim() || !reply.trim()) {
    return res.status(400).json({ error: "Name, keywords and reply are required." });
  }
  if (name.length > 100 || keywords.length > 1000 || reply.length > 4000) {
    return res.status(400).json({ error: "Rule name, keywords or reply is too long." });
  }
  if (!["all", "telegram", "whatsapp", "messenger"].includes(platform)) {
    return res.status(400).json({ error: "Unsupported platform." });
  }
  const cleanKeywords = [...new Set(keywords.split(",").map(value => value.trim()).filter(Boolean))].join(", ");
  if (!cleanKeywords) return res.status(400).json({ error: "Enter at least one keyword." });
  const result = db.prepare(
    "INSERT INTO reply_rules (name, keywords, reply, platform) VALUES (?, ?, ?, ?)"
  ).run(name.trim(), cleanKeywords, reply.trim(), platform);
  res.status(201).json(db.prepare("SELECT * FROM reply_rules WHERE id=? AND user_id=?").get(result.lastInsertRowid, req.session.userId));
});
app.patch("/api/reply-rules/:id", requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid rule ID." });
  const rule = db.prepare("SELECT * FROM reply_rules WHERE id=? AND user_id=?").get(id, req.session.userId);
  if (!rule) return res.status(404).json({ error: "Rule not found." });
  const patch = req.body || {};
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
    return res.status(400).json({ error: "Enabled must be true or false." });
  }
  const enabled = patch.enabled === undefined ? rule.enabled : (patch.enabled ? 1 : 0);
  db.prepare("UPDATE reply_rules SET enabled=? WHERE id=? AND user_id=?").run(enabled, id, req.session.userId);
  res.json(db.prepare("SELECT * FROM reply_rules WHERE id=? AND user_id=?").get(id, req.session.userId));
});
app.delete("/api/reply-rules/:id", requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid rule ID." });
  const result = db.prepare("DELETE FROM reply_rules WHERE id=? AND user_id=?").run(id, req.session.userId);
  if (!result.changes) return res.status(404).json({ error: "Rule not found." });
  res.json({ ok: true });
});
app.post("/api/send", requireAuth, async (req, res) => {
  const { platform, contactId, text } = req.body || {};
  if (!validPlatform(platform) || !contactId || typeof text !== "string" || !text.trim()) {
    return res.status(400).json({ error: "Platform, contact ID and message are required." });
  }
  if (text.length > 4000) return res.status(400).json({ error: "Message is too long." });
  try {
    await deliverReply(platform, contactId, text.trim(), req.session.userId);
    res.json({ ok: true });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Meta verification: use the same META_VERIFY_TOKEN in the Meta app dashboard.
app.get("/webhooks/meta", (req, res) => {
  const valid = req.query["hub.mode"] === "subscribe" &&
    safeEqualText(req.query["hub.verify_token"], process.env.META_VERIFY_TOKEN);
  if (!process.env.META_VERIFY_TOKEN || !valid) return res.sendStatus(403);
  res.status(200).send(String(req.query["hub.challenge"] || ""));
});
app.post("/webhooks/meta", (req, res) => {
  if (!verifyMetaSignature(req)) return res.sendStatus(401);
  res.sendStatus(200);
  setImmediate(async () => {
    for (const entry of req.body?.entry || []) {
      for (const event of entry.messaging || []) {
        if (event.message?.text && !event.message.is_echo && event.sender?.id) {
          await handleInbound("messenger", event.sender.id, event.sender.id, event.message.text, event.message.mid);
        }
      }
      for (const change of entry.changes || []) {
        for (const message of change.value?.messages || []) {
          if (message.type === "text" && message.from) {
            await handleInbound("whatsapp", message.from, message.from, message.text?.body || "", message.id);
          }
        }
      }
    }
  });
});
app.post("/webhooks/telegram", (req, res) => {
  if (!verifyTelegramSecret(req)) return res.sendStatus(401);
  res.sendStatus(200);
  setImmediate(async () => {
    const message = req.body?.message || req.body?.edited_message;
    if (message?.text && message.chat?.id) {
      const id = String(message.chat.id);
      const displayName = [message.from?.first_name, message.from?.last_name].filter(Boolean).join(" ") || id;
      await handleInbound("telegram", id, displayName, message.text, String(message.message_id));
    }
  });
});
app.get("/api/health", (req, res) => res.json({
  ok: true,
  service: "social-media-chat-hub",
  autoRepliesEnabled: process.env.AUTO_REPLY_ENABLED === "true",
  aiConfigured: Boolean(openai)
}));
app.use((error, req, res, next) => {
  console.error("Request error:", error.message);
  if (res.headersSent) return next(error);
  res.status(error.status || 400).json({ error: "Invalid request." });
});
app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

if (process.env.NODE_ENV === "production") {
  const missing = ["SESSION_SECRET", "DASHBOARD_PASSWORD"].filter(key => !process.env[key] || process.env[key].length < 16);
  if (missing.length) throw new Error("Production startup blocked: set strong " + missing.join(" and ") + " values (at least 16 characters).");
}

app.listen(port, () => {
  console.log("Social Media Chat Hub running on port " + port);
  if (process.env.NODE_ENV === "production" && !process.env.META_APP_SECRET) {
    console.warn("Set META_APP_SECRET before enabling production Meta webhooks.");
  }
});
