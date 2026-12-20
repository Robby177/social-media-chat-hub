const $ = (id) => document.getElementById(id);
let messages = [];
let activeKey = null;
let conversations = [];
let loadingMessages = false;
const keyOf = (m) => m.platform + ":" + m.contact_id;
async function api(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { "content-type": "application/json", ...(options.headers || {}) } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Request failed");
  return data;
}
function showApp() { $("login-screen").hidden = true; $("app-screen").hidden = false; loadMessages(); loadRules(); loadHealth(); }
async function loadHealth() {
  try {
    const health = await api("/api/health");
    $("automation-state").textContent = health.autoRepliesEnabled ? (health.aiConfigured ? "Rules + AI" : "Rules only") : "Off";
  } catch { $("automation-state").textContent = "Unknown"; }
}
async function checkSession() { try { const s = await api("/api/session"); if (s.authenticated) showApp(); } catch {} }
$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault(); $("login-error").textContent = "";
  try { await api("/api/login", { method: "POST", body: JSON.stringify({ email: $("email").value, password: $("password").value }) }); showApp(); }
  catch (err) { $("login-error").textContent = err.message; }
});
$("register-button").addEventListener("click", async () => {
  $("login-error").textContent = "";
  try {
    await api("/api/register", { method: "POST", body: JSON.stringify({ email: $("email").value, password: $("password").value }) });
    showApp();
  } catch (err) { $("login-error").textContent = err.message; }
});
$("logout").addEventListener("click", async () => { await api("/api/logout", { method: "POST" }); location.reload(); });
$("refresh").addEventListener("click", loadMessages);
function renderList() {
  const map = new Map();
  messages.forEach(m => map.set(keyOf(m), m));
  conversations = [...map.entries()].map(([key,last]) => ({ key,last })).reverse();
  $("message-count").textContent = String(conversations.length);
  $("conversation-items").innerHTML = "";
  if (!conversations.length) { $("conversation-items").innerHTML = '<p class="empty">No messages yet. Connect a channel and send a test message.</p>'; return; }
  conversations.forEach(({key,last}) => {
    const button = document.createElement("button"); button.className = "conversation" + (key === activeKey ? " selected" : "");
    const avatar = document.createElement("span"); avatar.className = "avatar"; avatar.textContent = (last.contact_name || "?").slice(0,1).toUpperCase();
    const info = document.createElement("span"); const name = document.createElement("strong"); name.textContent = last.contact_name || last.contact_id;
    const preview = document.createElement("small"); preview.textContent = last.platform + " · " + last.body.slice(0,42);
    info.append(name,preview); button.append(avatar,info); button.addEventListener("click",()=>selectConversation(key)); $("conversation-items").append(button);
  });
}
function selectConversation(key) {
  activeKey = key; const current = messages.filter(m => keyOf(m) === key); if (!current.length) return;
  $("chat-empty").hidden = true; $("chat-active").hidden = false;
  $("chat-name").textContent = current[0].contact_name || current[0].contact_id;
  $("chat-platform").textContent = current[0].platform;
  $("chat-avatar").textContent = ($("chat-name").textContent || "?").slice(0,1).toUpperCase();
  $("chat-messages").innerHTML = "";
  current.forEach(m => { const bubble = document.createElement("div"); bubble.className = "bubble " + m.direction; bubble.textContent = m.body; const time = document.createElement("time"); time.textContent = new Date(m.created_at + " UTC").toLocaleString(); bubble.append(time); $("chat-messages").append(bubble); });
  $("chat-messages").scrollTop = $("chat-messages").scrollHeight; renderList();
}
async function loadMessages() {
  if (loadingMessages) return;
  loadingMessages = true;
  try { messages = await api("/api/messages"); renderList(); if (activeKey && messages.some(m => keyOf(m) === activeKey)) selectConversation(activeKey); }
  catch (err) { console.error("Could not refresh inbox:", err); }
  finally { loadingMessages = false; }
}
$("send-form").addEventListener("submit", async (e) => {
  e.preventDefault(); if (!activeKey) return;
  const [platform, ...rest] = activeKey.split(":"); const contactId = rest.join(":"); const text = $("reply-text").value.trim(); if (!text) return;
  try { await api("/api/send", { method: "POST", body: JSON.stringify({ platform, contactId, text }) }); $("reply-text").value = ""; await loadMessages(); }
  catch (err) { alert(err.message); }
});
checkSession();
setInterval(() => { if (!$("app-screen").hidden) loadMessages(); }, 15000);


async function loadRules() {
  try {
    const rules = await api("/api/reply-rules");
    $("rules-list").innerHTML = "";
    if (!rules.length) { $("rules-list").innerHTML = '<p class="empty">No rules yet. Add a keyword rule above.</p>'; return; }
    rules.forEach(rule => {
      const item = document.createElement("div"); item.className = "rule-chip";
      const label = document.createElement("span"); label.textContent = rule.name + " · " + rule.platform + " · " + rule.keywords;
      const toggle = document.createElement("button"); toggle.textContent = rule.enabled ? "Enabled" : "Disabled";
      toggle.addEventListener("click", async () => { toggle.disabled = true; try { await api("/api/reply-rules/" + rule.id, {method:"PATCH",body:JSON.stringify({enabled:!rule.enabled})}); await loadRules(); } catch (err) { alert(err.message); } finally { toggle.disabled = false; } });
      const del = document.createElement("button"); del.className = "delete"; del.textContent = "Delete";
      del.addEventListener("click", async () => { if (confirm("Delete this reply rule?")) { del.disabled = true; try { await api("/api/reply-rules/" + rule.id, {method:"DELETE"}); await loadRules(); } catch (err) { alert(err.message); } finally { del.disabled = false; } } });
      item.append(label,toggle,del); $("rules-list").append(item);
    });
  } catch (err) { $("rules-list").textContent = err.message; }
}
$("rule-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/api/reply-rules", {method:"POST",body:JSON.stringify({
      name:$("rule-name").value, keywords:$("rule-keywords").value, reply:$("rule-reply").value, platform:$("rule-platform").value
    })});
    $("rule-form").reset(); await loadRules();
  } catch (err) { alert(err.message); }
});
