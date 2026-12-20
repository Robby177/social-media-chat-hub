# Social Hub — Unified Inbox

Social Hub is a responsive multi-user messaging dashboard for teams and small businesses. It brings customer conversations into one workspace and supports saved keyword replies with an optional AI fallback.

## Current features

- Email/password registration and login with salted scrypt password hashes.
- Private user workspaces: message history, reply rules, channel connections and AI business context are scoped to the signed-in user.
- SQLite persistence for application data and login sessions.
- Encrypted provider tokens using AES-256-GCM.
- Connect and disconnect one Telegram bot, WhatsApp Business number, Facebook Page and Instagram professional account per user.
- Telegram webhook registration is configured automatically when a bot is connected.
- Meta webhook routing maps Facebook Page and WhatsApp phone-number events to the correct connected workspace.
- Unified inbox, manual replies, responsive layout and keyword automation.
- Optional OpenAI fallback replies, disabled unless explicitly enabled.

## Requirements

- Node.js 22.x (the deployment and CI runtime).
- A public HTTPS deployment URL for live provider webhooks.
- A random 32-byte encryption key and a strong session secret.
- Telegram bot token from the official BotFather for Telegram.
- Meta app, Page access token and/or WhatsApp Business Platform access token for Meta channels.

## Local setup

1. Clone this repository and install dependencies:

```bash
npm install
```

2. Copy `.env.example` to `.env`.
3. Set `SESSION_SECRET` to at least 32 random characters.
4. Generate a random 32-byte key and encode it as 64 hexadecimal characters for `TOKEN_ENCRYPTION_KEY`. Example:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

5. Set `OWNER_EMAIL` and `DASHBOARD_PASSWORD` before first startup if you want a bootstrap owner account. The owner is created only when no user exists. Other users can register from the sign-in screen.
6. Start the application:

```bash
npm start
```

Open `http://localhost:3000`.

## Connect Telegram

1. Create a bot using Telegram's official BotFather.
2. Deploy Social Hub to a public HTTPS URL and set `APP_BASE_URL` to that exact origin.
3. Sign in, open **Channels**, and paste the bot token into the Telegram connection form.
4. The app validates the token, encrypts it, stores it for the current user and registers a unique webhook URL with Telegram.
5. A customer must start the bot before it can message them.

## Connect WhatsApp Business

1. Create a Meta app and configure the WhatsApp Business Platform product.
2. Obtain an access token with the required WhatsApp permissions and your Phone Number ID.
3. In Social Hub, open **Channels**, enter the Phone Number ID, WhatsApp Business Account ID (WABA ID) and access token, and connect.
4. In the Meta developer dashboard, configure the webhook callback as `https://YOUR_DOMAIN/webhooks/meta`, set the same `META_VERIFY_TOKEN` value, and subscribe to the WhatsApp messages webhook field.
5. Set `META_APP_SECRET` so incoming webhook payloads can be checked using Meta's SHA-256 signature.

## Connect Facebook Messenger

1. Create a Meta app, configure Messenger and select the Facebook Page you administer.
2. Obtain a Page access token with the required messaging permissions.
3. In Social Hub, open **Channels** and paste the Page access token into the Messenger connection form.
4. Configure the Meta webhook callback as `https://YOUR_DOMAIN/webhooks/meta`, use the same `META_VERIFY_TOKEN`, and subscribe the Page to the required Messenger message events.
5. Set `META_APP_SECRET` for webhook signature verification.

## Connect Instagram Direct Messages

1. Use an Instagram Business or Creator professional account. Personal Instagram accounts are not supported by the messaging API.
2. In Meta for Developers, create or open a Business app and add the Instagram product using **Instagram API with Instagram Login**.
3. Configure the Instagram login permissions, including `instagram_business_basic` and `instagram_business_manage_messages`. Complete App Review / Advanced Access requirements before onboarding accounts outside app roles.
4. Generate an access token for the Instagram professional account and find its Instagram User ID from the Instagram API account/profile information.
5. In Social Hub, open **Channels**, enter the Instagram User ID and its Instagram access token, then connect.
6. In the Meta app dashboard, configure the Instagram webhook callback as `https://YOUR_DOMAIN/webhooks/meta`, use the same `META_VERIFY_TOKEN`, and subscribe to the `messages` field for the Instagram object in the Meta App Dashboard; the app-level webhook subscription is configured there, not with the Page `subscribed_apps?subscribed_fields` API call.
7. Set `META_APP_SECRET` in the server environment so webhook signatures are verified.

Instagram's messaging API only allows replies within the platform's permitted messaging window and to people who have initiated a conversation with the professional account. Follow Meta's current messaging policies and permissions.

## Reply automation

- Create a rule with a name, comma-separated trigger keywords, a reply and a channel.
- Any matching keyword can trigger the saved reply.
- Keyword rules are checked before AI.
- To enable automation, set `AUTO_REPLY_ENABLED=true` in the server environment.
- AI fallback requires `OPENAI_API_KEY`. Each workspace can save its own verified business information in **Automations**; the AI is instructed not to invent business facts when no context is supplied.
- Keep automation disabled while testing. Monitor conversations and provide a human handoff when a question needs judgement.

## Security and deployment notes

- Passwords are never stored in plain text.
- Provider tokens are encrypted at rest. Keep `TOKEN_ENCRYPTION_KEY` private and back it up securely. Losing it makes stored provider tokens unrecoverable.
- Sessions are stored in SQLite, not the in-memory Express session store.
- Use HTTPS in production. Set `NODE_ENV=production`, a strong `SESSION_SECRET`, and `TOKEN_ENCRYPTION_KEY`.
- Protect your database backups and environment variables. Never commit `.env`, access tokens or webhook secrets.
- For larger production workloads, use managed PostgreSQL, a durable job queue, monitoring and automated backups.
- Follow provider policies, consent requirements, messaging windows and template rules. Do not send unsolicited bulk messages or automate personal accounts through unofficial methods.

## Deploy to Render

This repository includes a Render Blueprint in `render.yaml`.

1. Push or merge this branch into `main` on GitHub.
2. In Render, choose **New → Blueprint**, connect the `Robby177/social-media-chat-hub` repository, and select the branch containing `render.yaml`.
3. This project currently uses SQLite at `/tmp/messages.db` on the free Render plan. **That filesystem is temporary:** accounts, messages, sessions and encrypted channel credentials can be lost when the service restarts or redeploys. A persistent disk requires a paid Render web-service plan; for durable free-tier data, migrate the app to an external managed database before relying on it for production.
4. During Blueprint setup, enter a secure `TOKEN_ENCRYPTION_KEY` (64 hexadecimal characters generated with the command below). Keep it private and back it up securely; losing it makes saved provider tokens unreadable.
5. Set `ADMIN_EMAIL` to the exact email address that should administer the portal. Only a registered account signed in with that email can open `/admin`. After the first deploy, add `APP_BASE_URL` using your Render HTTPS service URL. Add `META_VERIFY_TOKEN` and `META_APP_SECRET` when configuring Meta webhooks. Add `OPENAI_API_KEY` only if you want AI fallback replies. Each user can save their own business information in the Automations page. Redeploy after changing environment variables.
6. Open the service URL, register your account, and test sign-in, inbox, and each channel separately. Keep `AUTO_REPLY_ENABLED=false` until real-provider tests are complete.

Generate the encryption key locally:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Render health check: `/health`. The current free Render configuration uses `/tmp/messages.db`, which is ephemeral. Do not use multiple web instances with this SQLite setup. For durable production storage, configure a persistent disk on a paid plan or migrate to managed PostgreSQL with shared session storage. For horizontal scaling, migrate to managed PostgreSQL and shared session storage first.

## Checks

```bash
npm test
```

The test command checks backend and browser JavaScript syntax, starts an isolated test server with a temporary SQLite database, and exercises health checks, authentication, workspace data isolation (including AI business context), reply-rule validation, automation settings and logout. It does not replace live provider testing with real Telegram and Meta accounts.
