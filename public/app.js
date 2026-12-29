const $ = (id) => document.getElementById(id);
let messages = [];
let connections = [];
let conversationMetadata = new Map();
let inboxFilter = "all";
let channelFilter = "all";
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
function finishBoot() {
  const loader = $("boot-loader");
  if (!loader || loader.classList.contains("is-leaving")) return;
  loader.classList.add("is-leaving");
  window.setTimeout(() => loader.remove(), 650);
}
async function checkSession() {
  const status = $("boot-status");
  try {
    if (status) status.textContent = "Checking your secure session";
    const session = await api("/api/session");
    if (session.authenticated) {
      if (status) status.textContent = "Opening your workspace";
      showApp(session.email);
    } else if (status) status.textContent = "Your workspace is ready";
  } catch {
    if (status) status.textContent = "Your workspace is ready";
  } finally {
    window.setTimeout(finishBoot, 260);
  }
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
  await Promise.allSettled([loadMessages(), loadConnections(), loadRules(), loadHealth(), loadAISettings(), loadConversationMetadata()]);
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
function metadataFor(key) {
  const split = key.indexOf(":");
  const platform = key.slice(0, split);
  const contactId = key.slice(split + 1);
  return conversationMetadata.get(platform + ":" + contactId) || { isStarred: false, isArchived: false, notes: "" };
}
async function loadConversationMetadata() {
  try {
    const rows = await api("/api/conversations/metadata");
    conversationMetadata = new Map(rows.map(row => [row.platform + ":" + row.contactId, row]));
    renderConversations();
    if (activeKey) updateConversationTools();
  } catch (error) { console.error("Conversation metadata refresh failed:", error); }
}
async function updateConversationMetadata(key, changes) {
  const split = key.indexOf(":");
  const platform = key.slice(0, split);
  const contactId = key.slice(split + 1);
  await api("/api/conversations/" + encodeURIComponent(platform) + "/" + encodeURIComponent(contactId), { method: "PATCH", body: JSON.stringify(changes) });
  await loadConversationMetadata();
}
function renderConversations() {
  const latest = new Map();
  messages.forEach(item => latest.set(keyOf(item), item));
  const search = ($("conversation-search").value || "").trim().toLowerCase();
  const items = [...latest.entries()].map(([key, last]) => ({ key, last })).reverse().filter(({ key, last }) => {
    const meta = metadataFor(key);
    const matchesSearch = !search || (last.contact_name + " " + last.contact_id + " " + last.body + " " + last.platform).toLowerCase().includes(search);
    const matchesStatus = inboxFilter === "archived" ? meta.isArchived : inboxFilter === "starred" ? meta.isStarred && !meta.isArchived : !meta.isArchived;
    return matchesSearch && matchesStatus && (channelFilter === "all" || last.platform === channelFilter);
  });
  $("message-count").textContent = String(items.length);
  $("nav-inbox-count").textContent = String([...latest.keys()].filter(key => !metadataFor(key).isArchived).length);
  $("conversation-items").innerHTML = "";
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = search ? "No conversations match your search." : inboxFilter === "archived" ? "No archived conversations." : "No conversations match these filters.";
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
    const star = document.createElement("span");
    star.className = "conversation-star";
    star.textContent = metadataFor(key).isStarred ? "★" : "";
    const time = document.createElement("span");
    time.className = "conversation-time";
    time.textContent = new Date(last.created_at + " UTC").toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    button.append(avatar, info, star, time);
    button.addEventListener("click", () => selectConversation(key));
    $("conversation-items").append(button);
  });
}

function updateConversationTools() {
  if (!activeKey) return;
  const meta = metadataFor(activeKey);
  $("star-conversation").textContent = meta.isStarred ? "★ Starred" : "☆ Star";
  $("archive-conversation").textContent = meta.isArchived ? "Restore" : "Archive";
}
$("inbox-filter").addEventListener("change", event => { inboxFilter = event.target.value; renderConversations(); });
$("channel-filter").addEventListener("change", event => { channelFilter = event.target.value; renderConversations(); });
$("star-conversation").addEventListener("click", async () => {
  if (!activeKey) return;
  try { await updateConversationMetadata(activeKey, { isStarred: !metadataFor(activeKey).isStarred }); toast("Star status updated."); }
  catch (error) { toast(error.message, true); }
});
$("archive-conversation").addEventListener("click", async () => {
  if (!activeKey) return;
  try {
    const archived = !metadataFor(activeKey).isArchived;
    await updateConversationMetadata(activeKey, { isArchived: archived });
    toast(archived ? "Conversation archived." : "Conversation restored.");
    if (archived && inboxFilter !== "archived") { activeKey = null; $("chat-active").hidden = true; $("chat-empty").hidden = false; }
    renderConversations();
  } catch (error) { toast(error.message, true); }
});
$("save-conversation-notes").addEventListener("click", async () => {
  if (!activeKey) return;
  const button = $("save-conversation-notes");
  button.disabled = true;
  try { await updateConversationMetadata(activeKey, { notes: $("conversation-notes-input").value }); toast("Private notes saved."); }
  catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
});
$("export-csv").addEventListener("click", () => {
  if (!messages.length) return toast("There are no messages to export yet.", true);
  const columns = ["date","channel","contact","contact_id","direction","message"];
  const quote = value => '"' + String(value ?? "").replace(/"/g, '""') + '"';
  const rows = [columns.join(","), ...messages.map(item => [item.created_at,item.platform,item.contact_name,item.contact_id,item.direction,item.body].map(quote).join(","))];
  const blob = new Blob(["\uFEFF" + rows.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url; link.download = "social-hub-messages.csv"; link.click();
  URL.revokeObjectURL(url);
  toast("Conversation export prepared.");
});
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
  $("conversation-notes-input").value = metadataFor(key).notes || "";
  updateConversationTools();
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
let whatsappSignupMessage = null;
window.addEventListener("message", event => {
  if (event.origin !== "https://www.facebook.com" && event.origin !== "https://web.facebook.com") return;
  let payload = event.data;
  if (typeof payload === "string") { try { payload = JSON.parse(payload); } catch { return; } }
  if (payload?.type !== "WA_EMBEDDED_SIGNUP") return;
  const data = payload.data || payload;
  if (data.event === "FINISH" || data.event === "FINISH_ONLY_WABA") {
    whatsappSignupMessage = {
      phoneNumberId: String(data.phone_number_id || ""),
      wabaId: String(data.waba_id || "")
    };
  } else if (data.event === "CANCEL") {
    whatsappSignupMessage = { error: "You cancelled WhatsApp setup in Meta." };
  } else if (data.event === "ERROR") {
    whatsappSignupMessage = { error: "Meta could not complete WhatsApp setup. Please try again." };
  }
});
function loadFacebookSdk() {
  return new Promise((resolve, reject) => {
    if (window.FB) return resolve(window.FB);
    const existing = document.getElementById("facebook-jssdk");
    if (existing) { existing.addEventListener("load", () => resolve(window.FB), { once: true }); existing.addEventListener("error", reject, { once: true }); return; }
    window.fbAsyncInit = () => resolve(window.FB);
    const script = document.createElement("script");
    script.id = "facebook-jssdk";
    script.src = "https://connect.facebook.net/en_US/sdk.js";
    script.async = true;
    script.defer = true;
    script.onerror = reject;
    document.head.appendChild(script);
  });
}
$("whatsapp-connect-form").addEventListener("submit", async event => {
  event.preventDefault();
  const button = $("whatsapp-connect-button");
  const help = $("whatsapp-connect-help");
  button.disabled = true;
  whatsappSignupMessage = null;
  try {
    const config = await api("/api/meta/embedded-signup-config");
    const FB = await loadFacebookSdk();
    await new Promise((resolve, reject) => {
      FB.init({ appId: config.appId, cookie: true, xfbml: false, version: "v27.0" });
      FB.login(response => {
        if (response?.authResponse?.code) return resolve(response.authResponse.code);
        reject(new Error("Meta sign-in was cancelled or did not return authorization. Please try again."));
      }, {
        config_id: config.configId,
        response_type: "code",
        override_default_response_type: true,
        extras: { featureType: "whatsapp_business_app_onboarding", sessionInfoVersion: "3" }
      });
      window.setTimeout(() => { if (!whatsappSignupMessage) help.textContent = "Finish the WhatsApp setup steps in the Meta window."; }, 1000);
    }).then(async code => {
      const deadline = Date.now() + 12000;
      while (!whatsappSignupMessage && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 250));
      if (!whatsappSignupMessage) throw new Error("Meta authorization finished, but account details were not received. Please try again and complete every step in the Meta window.");
      if (whatsappSignupMessage.error) throw new Error(whatsappSignupMessage.error);
      const result = await api("/api/connections/whatsapp/embedded", { method: "POST", body: JSON.stringify({ code, ...whatsappSignupMessage }) });
      toast((result.connection?.displayName || "WhatsApp Business") + " connected.");
      help.textContent = "Your WhatsApp Business account is connected.";
      await loadConnections();
    });
  } catch (error) {
    help.textContent = error.message;
    toast(error.message, true);
  } finally { button.disabled = false; }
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
