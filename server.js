require("dotenv").config();
const express = require("express");
const session = require("express-session");
const rateLimit = require("express-rate-limit");
const helmet = require("helmet");
const Database = require("better-sqlite3");
const OpenAI = require("openai");
const path = require("path");

const app = express();
const port = Number(process.env.PORT || 3000);
const db = new Database("messages.db");
db.pragma("journal_mode = WAL");
db.exec(`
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
`);
const insertMessage = db.prepare("INSERT INTO messages (platform, contact_id, contact_name, direction, body, external_id) VALUES (?, ?, ?, ?, ?, ?)");
db.exec(`
  CREATE TABLE IF NOT EXISTS reply_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    keywords TEXT NOT NULL,
    reply TEXT NOT NULL,
    platform TEXT NOT NULL DEFAULT 'all',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
const listRules = db.prepare("SELECT * FROM reply_rules ORDER BY id DESC");
const findRule = db.prepare("SELECT * FROM reply_rules WHERE enabled=1 AND (platform='all' OR platform=?) ORDER BY id ASC");
const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;

app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false }));
app.use(session({
  name: "smch.sid",
  secret: process.env.SESSION_SECRET || "development-only-change-me",
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 1000 * 60 * 60 * 12 }
}));
app.use("/api/login", rateLimit({ windowMs: 15 * 60 * 1000, limit: 10 }));
app.use(express.static(path.join(__dirname, "public")));

function requireAuth(req, res, next) {
  if (req.session && req.session.authenticated) return next();
  return res.status(401).json({ error: "Please sign in." });
}
function saveMessage(platform, contactId, contactName, direction, body, externalId = null) {
  return insertMessage.run(platform, String(contactId), contactName || String(contactId), direction, String(body), externalId);
}
async function sendTelegram(chatId, text) {
  if (!process.env.TELEGRAM_BOT_TOKEN) throw new Error("Telegram is not configured.");
  const r = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: chatId, text })
  });
  const data = await r.json();
  if (!r.ok || !data.ok) throw new Error(data.description || "Telegram send failed.");
  return String(data.result.message_id);
}
async function sendMeta(recipientId, text, product = "messenger") {
  const token = process.env.META_PAGE_ACCESS_TOKEN;
  if (!token) throw new Error("Meta messaging is not configured.");
  const url = product === "whatsapp"
    ? `https://graph.facebook.com/v21.0/${process.env.META_PHONE_NUMBER_ID}/messages`
    : "https://graph.facebook.com/v21.0/me/messages";
  const payload = product === "whatsapp"
    ? { messaging_product: "whatsapp", to: recipientId, type: "text", text: { body: text } }
    : { recipient: { id: recipientId }, message: { text } };
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(payload) });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error?.message || "Meta send failed.");
  return data.message_id || data.messages?.[0]?.id || null;
}
async function deliverReply(platform, contactId, reply) {
  let externalId;
  if (platform === "telegram") externalId = await sendTelegram(contactId, reply);
  else if (platform === "whatsapp") externalId = await sendMeta(contactId, reply, "whatsapp");
  else if (platform === "messenger") externalId = await sendMeta(contactId, reply, "messenger");
  if (externalId) saveMessage(platform, contactId, contactId, "outbound", reply, externalId);
}
async function maybeAutoReply(platform, contactId, body) {
  if (process.env.AUTO_REPLY_ENABLED !== "true") return;
  const normalized = String(body || "").toLocaleLowerCase();
  const rule = findRule.all(platform).find(item => item.keywords.split(",").map(k => k.trim().toLocaleLowerCase()).filter(Boolean).some(keyword => normalized.includes(keyword)));
  if (rule) { await deliverReply(platform, contactId, rule.reply); return; }
  if (!openai) return;
  const history = db.prepare("SELECT direction, body FROM messages WHERE platform=? AND contact_id=? ORDER BY id DESC LIMIT 12").all(platform, String(contactId)).reverse();
  const completion = await openai.chat.completions.create({
    model: process.env.OPENAI_MODEL || "gpt-4o-mini",
    messages: [
      { role: "system", content: "You are a helpful, concise customer support assistant. Be honest when you do not know. Do not request passwords, payment card details, or authentication codes. If a request needs a human, say so." },
      ...history.map(m => ({ role: m.direction === "inbound" ? "user" : "assistant", content: m.body }))
    ]
  });
  const reply = completion.choices[0]?.message?.content?.trim();
  if (reply) await deliverReply(platform, contactId, reply);
}

app.post("/api/login", (req, res) => {
  if (!process.env.DASHBOARD_PASSWORD || req.body.password !== process.env.DASHBOARD_PASSWORD) return res.status(401).json({ error: "Incorrect password." });
  req.session.authenticated = true;
  res.json({ ok: true });
});
app.post("/api/logout", (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.get("/api/session", (req, res) => res.json({ authenticated: Boolean(req.session?.authenticated) }));
app.get("/api/messages", requireAuth, (req, res) => {
  const rows = db.prepare("SELECT * FROM messages ORDER BY id DESC LIMIT 250").all();
  res.json(rows.reverse());
});
app.get("/api/reply-rules", requireAuth, (req, res) => res.json(listRules.all()));
app.post("/api/reply-rules", requireAuth, (req, res) => {
  const { name, keywords, reply, platform = "all" } = req.body || {};
  if (!name?.trim() || !keywords?.trim() || !reply?.trim()) return res.status(400).json({ error: "Name, keywords and reply are required." });
  if (!["all", "telegram", "whatsapp", "messenger"].includes(platform)) return res.status(400).json({ error: "Unsupported platform." });
  const result = db.prepare("INSERT INTO reply_rules (name, keywords, reply, platform) VALUES (?, ?, ?, ?)").run(name.trim(), keywords.trim(), reply.trim(), platform);
  res.status(201).json(db.prepare("SELECT * FROM reply_rules WHERE id=?").get(result.lastInsertRowid));
});
app.patch("/api/reply-rules/:id", requireAuth, (req, res) => {
  const rule = db.prepare("SELECT * FROM reply_rules WHERE id=?").get(Number(req.params.id));
  if (!rule) return res.status(404).json({ error: "Rule not found." });
  const enabled = req.body.enabled === undefined ? rule.enabled : (req.body.enabled ? 1 : 0);
  db.prepare("UPDATE reply_rules SET enabled=? WHERE id=?").run(enabled, rule.id);
  res.json(db.prepare("SELECT * FROM reply_rules WHERE id=?").get(rule.id));
});
app.delete("/api/reply-rules/:id", requireAuth, (req, res) => {
  db.prepare("DELETE FROM reply_rules WHERE id=?").run(Number(req.params.id));
  res.json({ ok: true });
});
app.post("/api/send", requireAuth, async (req, res) => {
  const { platform, contactId, text } = req.body || {};
  if (!["telegram", "whatsapp", "messenger"].includes(platform) || !contactId || !text?.trim()) return res.status(400).json({ error: "Platform, contact ID and message are required." });
  try {
    let externalId;
    if (platform === "telegram") externalId = await sendTelegram(contactId, text.trim());
    else externalId = await sendMeta(contactId, text.trim(), platform);
    saveMessage(platform, contactId, contactId, "outbound", text.trim(), externalId);
    res.json({ ok: true });
  } catch (error) { res.status(502).json({ error: error.message }); }
});

// Meta webhook verification (configure the same verify token in Meta developer settings).
app.get("/webhooks/meta", (req, res) => {
  const valid = req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === process.env.META_VERIFY_TOKEN;
  if (!valid) return res.sendStatus(403);
  res.status(200).send(req.query["hub.challenge"]);
});
app.post("/webhooks/meta", async (req, res) => {
  res.sendStatus(200);
  try {
    for (const entry of req.body.entry || []) {
      for (const event of entry.messaging || []) {
        if (event.message?.text && !event.message.is_echo) {
          const id = event.sender?.id;
          saveMessage("messenger", id, id, "inbound", event.message.text, event.message.mid);
          await maybeAutoReply("messenger", id, event.message.text);
        }
      }
      for (const change of entry.changes || []) {
        for (const msg of change.value?.messages || []) {
          if (msg.type === "text") {
            const id = msg.from;
            const body = msg.text?.body || "";
            saveMessage("whatsapp", id, id, "inbound", body, msg.id);
            await maybeAutoReply("whatsapp", id, body);
          }
        }
      }
    }
  } catch (error) { console.error("Meta webhook processing error:", error.message); }
});
app.post("/webhooks/telegram", async (req, res) => {
  res.sendStatus(200);
  try {
    const msg = req.body.message;
    if (msg?.text && msg.chat?.id) {
      const id = String(msg.chat.id);
      saveMessage("telegram", id, msg.from?.first_name || id, "inbound", msg.text, String(msg.message_id));
      await maybeAutoReply("telegram", id, msg.text);
    }
  } catch (error) { console.error("Telegram webhook processing error:", error.message); }
});
app.get("/api/health", (req, res) => res.json({ ok: true, service: "social-media-chat-hub" }));

app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.listen(port, () => console.log(`Social Media Chat Hub running on port ${port}`));
