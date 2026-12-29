const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");
const { Client } = require("pg");

let child;
let baseUrl;
let testClient;
let testDatabaseUrl;

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function request(route, options = {}, cookie) {
  const headers = { ...(options.headers || {}) };
  if (cookie) headers.cookie = cookie;
  if (options.body && !headers["content-type"]) headers["content-type"] = "application/json";
  return fetch(baseUrl + route, { ...options, headers });
}

function sessionCookie(response) {
  const value = response.headers.get("set-cookie") || "";
  assert.match(value, /smch\.sid=/, "authentication should issue a session cookie");
  return value.split(";")[0];
}

test("application smoke tests", { concurrency: false }, async t => {
  assert.ok(process.env.DATABASE_URL, "DATABASE_URL must be configured for PostgreSQL smoke tests");
  const parsedDatabaseUrl = new URL(process.env.DATABASE_URL);
  parsedDatabaseUrl.pathname = "/social_hub_test";
  parsedDatabaseUrl.searchParams.delete("options");
  testDatabaseUrl = parsedDatabaseUrl.toString();
  testClient = new Client({ connectionString: testDatabaseUrl });
  await testClient.connect();
  await testClient.query("DROP SCHEMA IF EXISTS public CASCADE");
  await testClient.query("CREATE SCHEMA public");
  await testClient.query("GRANT ALL ON SCHEMA public TO CURRENT_USER");
  await testClient.end();
  testClient = null;
  const port = await unusedPort();
  baseUrl = "http://127.0.0.1:" + port;
  let startupError = "";
  child = spawn(process.execPath, ["server.js"], {
    cwd: path.resolve(__dirname, ".."),
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(port),
      DATABASE_URL: testDatabaseUrl,
      SESSION_SECRET: "test-session-secret-with-more-than-32-characters",
      TOKEN_ENCRYPTION_KEY: "a".repeat(64),
      AUTO_REPLY_ENABLED: "false",
      OPENAI_API_KEY: "",
      ADMIN_EMAIL: "admin@example.test"
    },
    stdio: ["ignore", "ignore", "pipe"]
  });

  t.after(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => {
        const timeout = setTimeout(resolve, 2000);
        child.once("exit", () => { clearTimeout(timeout); resolve(); });
      });
    }
    if (testClient) await testClient.end();
  });

  child.stderr?.on("data", chunk => { startupError += chunk.toString(); });
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error("Application exited before it became healthy. " + startupError);
    try {
      const response = await fetch(baseUrl + "/health");
      if (response.ok) { ready = true; break; }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, "application should start and pass its health check");

  await t.test("serves the dashboard and health endpoint", async () => {
    const health = await request("/health");
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
    const page = await request("/");
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Social Hub/);
  });

  await t.test("protects workspace APIs from unauthenticated access", async () => {
    const response = await request("/api/messages");
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "no-store");
  });

  let userACookie;
  let userBCookie;
  let ruleId;

  await t.test("registers a workspace and creates a private reply rule", async () => {
    const response = await request("/api/register", {
      method: "POST",
      body: JSON.stringify({ email: "owner@example.test", password: "correct-horse-battery-1" })
    });
    assert.equal(response.status, 201);
    userACookie = sessionCookie(response);
    assert.equal((await response.json()).email, "owner@example.test");

    const created = await request("/api/reply-rules", {
      method: "POST",
      body: JSON.stringify({ name: "Opening hours", keywords: "hours, open", reply: "We are open weekdays.", platform: "all" })
    }, userACookie);
    assert.equal(created.status, 201);
    ruleId = (await created.json()).id;

    const listed = await request("/api/reply-rules", {}, userACookie);
    assert.equal(listed.status, 200);
    assert.equal((await listed.json()).length, 1);

    const aiSaved = await request("/api/settings/ai", {
      method: "PATCH", body: JSON.stringify({ businessContext: "Owner business sells coffee in Nairobi." })
    }, userACookie);
    assert.equal(aiSaved.status, 200);
  });

  await t.test("isolates two registered workspaces", async () => {
    const response = await request("/api/register", {
      method: "POST",
      body: JSON.stringify({ email: "second@example.test", password: "another-secure-password-2" })
    });
    assert.equal(response.status, 201);
    userBCookie = sessionCookie(response);

    const aiBefore = await request("/api/settings/ai", {}, userBCookie);
    assert.equal((await aiBefore.json()).businessContext, "");
    const aiBSave = await request("/api/settings/ai", {
      method: "PATCH", body: JSON.stringify({ businessContext: "Second workspace sells books." })
    }, userBCookie);
    assert.equal(aiBSave.status, 200);
    const aiBAfter = await request("/api/settings/ai", {}, userBCookie);
    assert.equal((await aiBAfter.json()).businessContext, "Second workspace sells books.");
    const aiAAfter = await request("/api/settings/ai", {}, userACookie);
    assert.equal((await aiAAfter.json()).businessContext, "Owner business sells coffee in Nairobi.");

    const rules = await request("/api/reply-rules", {}, userBCookie);
    assert.deepEqual(await rules.json(), []);
    const messages = await request("/api/messages", {}, userBCookie);
    assert.deepEqual(await messages.json(), []);

    const forbiddenUpdate = await request("/api/reply-rules/" + ruleId, {
      method: "PATCH", body: JSON.stringify({ enabled: false })
    }, userBCookie);
    assert.equal(forbiddenUpdate.status, 404);

    const forbiddenDelete = await request("/api/reply-rules/" + ruleId, { method: "DELETE" }, userBCookie);
    assert.equal(forbiddenDelete.status, 404);

    const ownerRules = await request("/api/reply-rules", {}, userACookie);
    assert.equal((await ownerRules.json())[0].enabled, 1);
  });

  await t.test("restricts the admin portal and overview to the configured admin", async () => {
    const anonymousPage = await request("/admin-portal", { redirect: "manual" });
    assert.equal(anonymousPage.status, 302);
    const anonymousApi = await request("/api/admin/overview");
    assert.equal(anonymousApi.status, 401);

    const regularPage = await request("/admin-portal", { redirect: "manual" }, userACookie);
    assert.equal(regularPage.status, 403);
    const regularApi = await request("/api/admin/overview", {}, userACookie);
    assert.equal(regularApi.status, 403);

    const adminRegister = await request("/api/register", {
      method: "POST",
      body: JSON.stringify({ email: "admin@example.test", password: "admin-secure-password-123" })
    });
    assert.equal(adminRegister.status, 201);
    const adminCookie = sessionCookie(adminRegister);
    const adminPage = await request("/admin-portal", {}, adminCookie);
    assert.equal(adminPage.status, 200);
    assert.match(await adminPage.text(), /Confirm your password/);
    const accessBeforeVerification = await request("/api/admin/access", {}, adminCookie);
    assert.equal(accessBeforeVerification.status, 200);
    assert.equal((await accessBeforeVerification.json()).verified, false);
    const overviewBeforeVerification = await request("/api/admin/overview", {}, adminCookie);
    assert.equal(overviewBeforeVerification.status, 401);
    const wrongPassword = await request("/api/admin/reauth", {
      method: "POST", body: JSON.stringify({ password: "wrong-password" })
    }, adminCookie);
    assert.equal(wrongPassword.status, 401);
    const reauthenticated = await request("/api/admin/reauth", {
      method: "POST", body: JSON.stringify({ password: "admin-secure-password-123" })
    }, adminCookie);
    assert.equal(reauthenticated.status, 200);
    const accessAfterVerification = await request("/api/admin/access", {}, adminCookie);
    assert.equal((await accessAfterVerification.json()).verified, true);
    const overview = await request("/api/admin/overview", {}, adminCookie);
    assert.equal(overview.status, 200);
    const data = await overview.json();
    assert.equal(data.adminEmail, "admin@example.test");
    assert.equal(data.totals.users, 3);
    assert.ok(Array.isArray(data.channels));
    assert.ok(Array.isArray(data.recentMessages));

    const selfSignOut = await request("/api/admin/users/3/sign-out", { method: "POST" }, adminCookie);
    assert.equal(selfSignOut.status, 400);
    const signedOut = await request("/api/admin/users/2/sign-out", { method: "POST" }, adminCookie);
    assert.equal(signedOut.status, 200);
    assert.equal((await signedOut.json()).email, "second@example.test");
    const revokedSession = await request("/api/session", {}, userBCookie);
    assert.equal((await revokedSession.json()).authenticated, false);

    const activeLoginBeforeSuspension = await request("/api/login", {
      method: "POST", body: JSON.stringify({ email: "second@example.test", password: "another-secure-password-2" })
    });
    assert.equal(activeLoginBeforeSuspension.status, 200);
    const activeUserCookie = sessionCookie(activeLoginBeforeSuspension);

    const suspended = await request("/api/admin/users/2/status", {
      method: "PATCH", body: JSON.stringify({ status: "suspended", reason: "Repeated abuse" })
    }, adminCookie);
    assert.equal(suspended.status, 200);
    const suspendedSession = await request("/api/session", {}, activeUserCookie);
    assert.equal((await suspendedSession.json()).authenticated, false);
    const blockedLogin = await request("/api/login", {
      method: "POST", body: JSON.stringify({ email: "second@example.test", password: "another-secure-password-2" })
    });
    assert.equal(blockedLogin.status, 401);

    const restored = await request("/api/admin/users/2/status", {
      method: "PATCH", body: JSON.stringify({ status: "active" })
    }, adminCookie);
    assert.equal(restored.status, 200);
    const allowedLogin = await request("/api/login", {
      method: "POST", body: JSON.stringify({ email: "second@example.test", password: "another-secure-password-2" })
    });
    assert.equal(allowedLogin.status, 200);
  });

  await t.test("validates reply rules and automation settings", async () => {
    const invalidRule = await request("/api/reply-rules", {
      method: "POST",
      body: JSON.stringify({ name: "Bad", keywords: "test", reply: "reply", platform: "unknown" })
    }, userACookie);
    assert.equal(invalidRule.status, 400);

    const emptyKeywords = await request("/api/reply-rules", {
      method: "POST",
      body: JSON.stringify({ name: "Empty", keywords: " ,  , ", reply: "Reply", platform: "all" })
    }, userACookie);
    assert.equal(emptyKeywords.status, 400);

    const invalidSetting = await request("/api/settings/automation", {
      method: "PATCH", body: JSON.stringify({ enabled: "yes" })
    }, userACookie);
    assert.equal(invalidSetting.status, 400);

    const health = await request("/api/health", {}, userACookie);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).masterEnabled, false);

    const oversizedContext = await request("/api/settings/ai", {
      method: "PATCH", body: JSON.stringify({ businessContext: "x".repeat(6001) })
    }, userACookie);
    assert.equal(oversizedContext.status, 400);
  });

  await t.test("rejects duplicate accounts and logs out cleanly", async () => {
    const duplicate = await request("/api/register", {
      method: "POST",
      body: JSON.stringify({ email: "OWNER@example.test", password: "correct-horse-battery-1" })
    });
    assert.equal(duplicate.status, 409);

    const logout = await request("/api/logout", { method: "POST" }, userACookie);
    assert.equal(logout.status, 200);
    const session = await request("/api/session", {}, userACookie);
    assert.equal((await session.json()).authenticated, false);

    const badLogin = await request("/api/login", {
      method: "POST",
      body: JSON.stringify({ email: "owner@example.test", password: "wrong-password" })
    });
    assert.equal(badLogin.status, 401);

    const oversizedLogin = await request("/api/login", {
      method: "POST",
      body: JSON.stringify({ email: "owner@example.test", password: "x".repeat(201) })
    });
    assert.equal(oversizedLogin.status, 401);

    const login = await request("/api/login", {
      method: "POST",
      body: JSON.stringify({ email: "OWNER@example.test", password: "correct-horse-battery-1" })
    });
    assert.equal(login.status, 200);
    assert.equal((await login.json()).email, "owner@example.test");
    const loggedInCookie = sessionCookie(login);
    assert.equal((await (await request("/api/session", {}, loggedInCookie)).json()).authenticated, true);
  });

});
