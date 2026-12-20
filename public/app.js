const $ = (id) => document.getElementById(id);
let messages = [];
let connections = [];
let activeKey = null;
let currentView = "inbox";
let authMode = "login";
let busy = false;
let toastTimer;
const keyOf = message => message.platform + ":" + message.contact_id;
const platformNames = { telegram: "Telegram", whatsapp: "WhatsApp Business", messenger: "Messenger", instagram: "Instagram" };
async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { ...(options.body ? { "content-type": "application/json" } : {}), ...(options.headers || {}) }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Something went wrong. Please try again.");
  return data;
}
function toast(message, isError = false) {
  const element = $("toast");
  element.textContent = message;
  element.className = "toast show" + (isError ? " error" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { element.className = "toast"; }, 3200);
}
function setAuthMode(mode) {
  authMode = mode;
  const registering = mode === "register";
  $("auth-eyebrow").textContent = registering ? "CREATE YOUR WORKSPACE" : "WELCOME BACK";
  $("auth-title").textContent = registering ? "Create your account" : "Sign in to your workspace";
  $("auth-subtitle").textContent = registering ? "Start managing customer conversations in one place." : "Pick up where your team left off.";
  $("auth-submit").innerHTML = registering ? 'Create account <span>→</span>' : 'Sign in <span>→</span>';
  $("auth-switch-copy").textContent = registering ? "Already have an account?" : "New to Social Hub?";
  $("auth-switch").textContent = registering ? "Sign in" : "Create an account";
  $("password").autocomplete = registering ? "new-password" : "current-password";
  $("auth-error").textContent = "";
}
$("auth-switch").addEventListener("click", () => setAuthMode(authMode === "login" ? "register" : "login"));
$("auth-form").addEventListener("submit", async event => {
  event.preventDefault();
  const button = $("auth-submit");
  button.disabled = true;
  $("auth-error").textContent = "";
  try {
    const endpoint = authMode === "register" ? "/api/register" : "/api/login";
    const result = await api(endpoint, { method: "POST", body: JSON.stringify({ email: $("email").value.trim(), password: $("password").value }) });
    $("password").value = "";
    showApp(result.email);
  } catch (error) { $("auth-error").textContent = error.message; }
  finally { button.disabled = false; }
});
function showApp(email) {
  $("auth-screen").hidden = true;
  $("app-screen").hidden = false;
  if (email) $("profile-email").textContent = email;
  $("profile-avatar").textContent = (email || "U").slice(0, 1).toUpperCase();
  loadAll();
}
async function checkSession() {
  try {
    const session = await api("/api/session");
    if (session.authenticated) showApp(session.email);
  } catch {}
}
$("logout").addEventListener("click", async () => {
  try { await api("/api/logout", { method: "POST" }); location.reload(); }
  catch (error) { toast(error.message, true); }
});

function showView(view) {
  currentView = view;
  ["inbox", "channels", "automation"].forEach(name => {
    $("view-" + name).hidden = name !== view;
  });
  document.querySelectorAll(".nav-item").forEach(button => button.classList.toggle("active", button.dataset.view === view));
  const titles = { inbox: "Inbox", channels: "Channels", automation: "Automations" };
  $("page-title").textContent = titles[view];
  $("breadcrumb-current").textContent = titles[view];
}
document.querySelectorAll("[data-view]").forEach(button => button.addEventListener("click", () => showView(button.dataset.view)));
$("refresh").addEventListener("click", loadAll);

async function loadAll() {
  await Promise.allSettled([loadMessages(), loadConnections(), loadRules(), loadHealth(), loadAISettings()]);
}
async function loadHealth() {
  try {
    const health = await api("/api/health");
    const enabled = health.autoRepliesEnabled;
    $("automation-state").textContent = enabled ? (health.aiConfigured ? "Rules + AI active" : "Rules active") : (health.masterEnabled ? "Automation off" : "Disabled by administrator");
    $("automation-toggle").setAttribute("aria-pressed", String(Boolean(health.userEnabled)));
    $("automation-toggle").querySelector(".toggle-hint").textContent = health.userEnabled ? "Pause" : "Enable";
    $("automation-toggle").disabled = !health.masterEnabled;
    $("automation-toggle").title = health.masterEnabled ? "Turn automatic replies on or off for this workspace" : "The site administrator must enable AUTO_REPLY_ENABLED on the server first.";
    $("automation-toggle").querySelector(".pulse-dot").style.background = enabled ? "#26b47a" : "#a6aebb";
    $("ai-status").textContent = health.aiConfigured ? "AI configured" : "AI not configured";
    $("system-status-text").textContent = "System ready";
  } catch { $("system-status-text").textContent = "Status unavailable"; $("ai-status").textContent = "Status unavailable"; }
}
$("automation-toggle").addEventListener("click", async () => {
  const enabled = $("automation-toggle").getAttribute("aria-pressed") !== "true";
  $("automation-toggle").disabled = true;
  try {
    await api("/api/settings/automation", { method: "PATCH", body: JSON.stringify({ enabled }) });
    toast(enabled ? "Automatic replies enabled for this workspace." : "Automatic replies paused.");
    await loadHealth();
  } catch (error) { toast(error.message, true); }
  finally { $("automation-toggle").disabled = false; }
});
async function loadAISettings() {
  try {
    const settings = await api("/api/settings/ai");
    $("ai-business-context").value = settings.businessContext || "";
  } catch (error) { $("ai-context-error").textContent = error.message; }
}
async function loadConnections() {
  try {
    connections = await api("/api/connections");
    renderConnections();
    $("metric-channels").textContent = String(connections.length);
  } catch (error) { toast(error.message, true); }
}
function renderConnections() {
  const byPlatform = new Map(connections.map(item => [item.platform, item]));
  document.querySelectorAll(".channel-card[data-platform]").forEach(card => {
    const platform = card.dataset.platform;
    const connection = byPlatform.get(platform);
    const state = card.querySelector(".channel-state");
    const form = card.querySelector("form");
    let disconnect = card.querySelector(".disconnect-channel");
    if (connection) {
      state.textContent = "Connected";
      state.className = "channel-state connected";
      if (form) form.hidden = true;
      if (!disconnect) {
        disconnect = document.createElement("button");
        disconnect.type = "button";
        disconnect.className = "btn btn-outline btn-wide disconnect-channel";
        card.append(disconnect);
      }
      disconnect.textContent = "Disconnect account";
      disconnect.onclick = async () => {
        if (!confirm("Disconnect " + connection.displayName + "?")) return;
        disconnect.disabled = true;
        try { await api("/api/connections/" + connection.id, { method: "DELETE" }); toast("Channel disconnected."); await loadConnections(); }
        catch (error) { toast(error.message, true); disconnect.disabled = false; }
      };
      disconnect.hidden = false;
      const title = card.querySelector("h3");
      if (title) title.title = connection.displayName;
    } else {
      state.textContent = "Not connected";
      state.className = "channel-state";
      if (form) form.hidden = false;
      if (disconnect) disconnect.hidden = true;
    }
  });
}
async function loadMessages() {
  if (busy) return;
  busy = true;
  try {
    messages = await api("/api/messages");
    renderConversations();
    if (activeKey && messages.some(item => keyOf(item) === activeKey)) selectConversation(activeKey);
    else if (activeKey) { activeKey = null; $("chat-active").hidden = true; $("chat-empty").hidden = false; }
    const conversations = new Set(messages.map(keyOf));
    $("metric-conversations").textContent = String(conversations.size);
    $("metric-messages").textContent = String(messages.filter(item => item.direction === "inbound").length);
  } catch (error) { console.error("Inbox refresh failed:", error); }
  finally { busy = false; }
}
function renderConversations() {
  const latest = new Map();
  messages.forEach(item => latest.set(keyOf(item), item));
  const search = ($("conversation-search").value || "").trim().toLowerCase();
  const items = [...latest.entries()].map(([key, last]) => ({ key, last })).reverse()
    .filter(({ last }) => !search || (last.contact_name + " " + last.contact_id + " " + last.body + " " + last.platform).toLowerCase().includes(search));
  $("message-count").textContent = String(latest.size);
  $("nav-inbox-count").textContent = String(latest.size);
  $("conversation-items").innerHTML = "";
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = search ? "No conversations match your search." : "Your conversations will appear here after a channel receives a message.";
    $("conversation-items").append(empty);
    return;
  }
  items.forEach(({ key, last }) => {
    const button = document.createElement("button");
    button.className = "conversation" + (key === activeKey ? " selected" : "");
    const avatar = document.createElement("span");
    avatar.className = "conversation-avatar";
    avatar.textContent = (last.contact_name || "?").slice(0, 1).toUpperCase();
    const info = document.createElement("span");
    info.className = "conversation-info";
    const name = document.createElement("strong");
    name.textContent = last.contact_name || last.contact_id;
    const preview = document.createElement("small");
    preview.textContent = (platformNames[last.platform] || last.platform) + " · " + last.body.slice(0, 48);
    info.append(name, preview);
    const time = document.createElement("span");
    time.className = "conversation-time";
    time.textContent = new Date(last.created_at + " UTC").toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    button.append(avatar, info, time);
    button.addEventListener("click", () => selectConversation(key));
    $("conversation-items").append(button);
  });
}
function selectConversation(key) {
  activeKey = key;
  const current = messages.filter(item => keyOf(item) === key);
  if (!current.length) return;
  $("chat-empty").hidden = true;
  $("chat-active").hidden = false;
  const latest = current[current.length - 1];
  $("chat-name").textContent = latest.contact_name || latest.contact_id;
  $("chat-platform").textContent = platformNames[latest.platform] || latest.platform;
  $("chat-avatar").textContent = ($("chat-name").textContent || "?").slice(0, 1).toUpperCase();
  $("chat-messages").innerHTML = "";
  current.forEach(item => {
    const bubble = document.createElement("div");
    bubble.className = "bubble " + item.direction;
    bubble.textContent = item.body;
    const time = document.createElement("time");
    time.textContent = new Date(item.created_at + " UTC").toLocaleString();
    bubble.append(time);
    $("chat-messages").append(bubble);
  });
  $("chat-messages").scrollTop = $("chat-messages").scrollHeight;
  document.querySelectorAll(".conversation").forEach(button => button.classList.remove("selected"));
  renderConversations();
}
$("conversation-search").addEventListener("input", renderConversations);
$("send-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (!activeKey) return;
  const split = activeKey.indexOf(":");
  const platform = activeKey.slice(0, split);
  const contactId = activeKey.slice(split + 1);
  const text = $("reply-text").value.trim();
  if (!text) return;
  const button = $("send-form").querySelector("button");
  button.disabled = true;
  try {
    await api("/api/send", { method: "POST", body: JSON.stringify({ platform, contactId, text }) });
    $("reply-text").value = "";
    toast("Reply sent.");
    await loadMessages();
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
});

async function loadRules() {
  try {
    const rules = await api("/api/reply-rules");
    $("rules-list").innerHTML = "";
    $("rules-count").textContent = String(rules.length);
    if (!rules.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "No saved rules yet. Create your first reply rule to save time on common questions.";
      $("rules-list").append(empty);
      return;
    }
    rules.forEach(rule => {
      const item = document.createElement("article");
      item.className = "saved-rule";
      const top = document.createElement("div");
      top.className = "saved-rule-top";
      const title = document.createElement("strong");
      title.textContent = rule.name;
      const actions = document.createElement("div");
      actions.className = "rule-actions";
      const toggle = document.createElement("button");
      toggle.className = "mini-btn";
      toggle.textContent = rule.enabled ? "Enabled" : "Paused";
      toggle.addEventListener("click", async () => {
        toggle.disabled = true;
        try { await api("/api/reply-rules/" + rule.id, { method: "PATCH", body: JSON.stringify({ enabled: !rule.enabled }) }); await loadRules(); }
        catch (error) { toast(error.message, true); }
      });
      const remove = document.createElement("button");
      remove.className = "mini-btn danger";
      remove.textContent = "Delete";
      remove.addEventListener("click", async () => {
        if (!confirm("Delete this reply rule?")) return;
        remove.disabled = true;
        try { await api("/api/reply-rules/" + rule.id, { method: "DELETE" }); toast("Reply rule deleted."); await loadRules(); }
        catch (error) { toast(error.message, true); remove.disabled = false; }
      });
      actions.append(toggle, remove);
      top.append(title, actions);
      const reply = document.createElement("p");
      reply.textContent = rule.reply;
      const meta = document.createElement("div");
      meta.className = "rule-meta";
      meta.textContent = rule.platform + " · Triggers: " + rule.keywords;
      item.append(top, reply, meta);
      $("rules-list").append(item);
    });
  } catch (error) { toast(error.message, true); }
}
$("ai-context-form").addEventListener("submit", async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  $("ai-context-error").textContent = "";
  try {
    await api("/api/settings/ai", { method: "PATCH", body: JSON.stringify({ businessContext: $("ai-business-context").value }) });
    toast("AI business information saved privately to this workspace.");
  } catch (error) { $("ai-context-error").textContent = error.message; }
  finally { button.disabled = false; }
});

$("rule-form").addEventListener("submit", async event => {
  event.preventDefault();
  const button = $("rule-form").querySelector("button");
  button.disabled = true;
  $("rule-error").textContent = "";
  try {
    await api("/api/reply-rules", { method: "POST", body: JSON.stringify({
      name: $("rule-name").value, keywords: $("rule-keywords").value, reply: $("rule-reply").value, platform: $("rule-platform").value
    }) });
    $("rule-form").reset();
    toast("Reply rule saved.");
    await loadRules();
  } catch (error) { $("rule-error").textContent = error.message; }
  finally { button.disabled = false; }
});

$("telegram-connect-form").addEventListener("submit", async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  try {
    await api("/api/connections/telegram", { method: "POST", body: JSON.stringify({ token: $("telegram-token").value.trim() }) });
    $("telegram-token").value = "";
    toast("Telegram bot connected.");
    await loadConnections();
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
});
async function connectMeta(platform, token, phoneNumberId, wabaId) {
  await api("/api/connections/meta", { method: "POST", body: JSON.stringify({ platform, token, phoneNumberId, wabaId }) });
  toast((platformNames[platform] || platform) + " connected.");
  await loadConnections();
}
$("whatsapp-connect-form").addEventListener("submit", async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  try {
    await connectMeta("whatsapp", $("whatsapp-token").value.trim(), $("whatsapp-phone-id").value.trim(), $("whatsapp-waba-id").value.trim());
    $("whatsapp-token").value = "";
    $("whatsapp-phone-id").value = "";
    $("whatsapp-waba-id").value = "";
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
});
$("instagram-connect-form").addEventListener("submit", async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  try {
    await api("/api/connections/instagram", { method: "POST", body: JSON.stringify({
      instagramUserId: $("instagram-user-id").value.trim(),
      token: $("instagram-token").value.trim()
    }) });
    $("instagram-user-id").value = "";
    $("instagram-token").value = "";
    toast("Instagram professional account connected.");
    await loadConnections();
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
});
$("messenger-connect-form").addEventListener("submit", async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  try {
    await connectMeta("messenger", $("messenger-token").value.trim(), "");
    $("messenger-token").value = "";
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
});

checkSession();
setInterval(() => { if (!$("app-screen").hidden) loadMessages(); }, 15000);
