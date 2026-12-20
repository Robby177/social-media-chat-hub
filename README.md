# Social Hub — Unified Inbox

Social Hub is a responsive multi-user messaging dashboard for teams and small businesses. It brings customer conversations into one workspace and supports saved keyword replies with an optional AI fallback.

## Current features

- Email/password registration and login with salted scrypt password hashes.
- Private user workspaces: message history, reply rules, channel connections and AI context are scoped to the signed-in user.
- SQLite persistence for application data and login sessions.
- Encrypted provider tokens using AES-256-GCM.
- Connect and disconnect one Telegram bot, WhatsApp Business number, Facebook Page and Instagram professional account per user.
- Telegram webhook registration is configured automatically when a bot is connected.
- Meta webhook routing maps Facebook Page and WhatsApp phone-number events to the correct connected workspace.
- Unified inbox, manual replies, responsive layout and keyword automation.
- Optional OpenAI fallback replies, disabled unless explicitly enabled.

## Requirements

- Node.js 20 or newer.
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

## Instagram

Instagram messaging is not connected in this release. It requires an eligible Instagram professional account, linked Meta assets, the appropriate Meta API product, permissions and webhook subscriptions. The dashboard labels this honestly as not yet available.

## Connect Instagram Direct Messages

1. Use an Instagram Business or Creator professional account. Personal Instagram accounts are not supported by the messaging API.
2. In Meta for Developers, create or open a Business app and add the Instagram product using **Instagram API with Instagram Login**.
3. Configure the Instagram login permissions, including `instagram_business_basic` and `instagram_business_manage_messages`. Complete App Review / Advanced Access requirements before onboarding accounts outside app roles.
4. Generate an access token for the Instagram professional account and find its Instagram User ID from the Instagram API account/profile information.
5. In Social Hub, open **Channels**, enter the Instagram User ID and its Instagram access token, then connect.
6. In the Meta app dashboard, configure the Instagram webhook callback as `https://YOUR_DOMAIN/webhooks/meta`, use the same `META_VERIFY_TOKEN`, and subscribe to the `messages` field for the Instagram object.
7. Set `META_APP_SECRET` in the server environment so webhook signatures are verified.

Instagram's messaging API only allows replies within the platform's permitted messaging window and to people who have initiated a conversation with the professional account. Follow Meta's current messaging policies and permissions.

## Reply automation

- Create a rule with a name, comma-separated trigger keywords, a reply and a channel.
- Any matching keyword can trigger the saved reply.
- Keyword rules are checked before AI.
- To enable automation, set `AUTO_REPLY_ENABLED=true` in the server environment.
- AI fallback requires `OPENAI_API_KEY`. Set `AI_BUSINESS_CONTEXT` to verified business information; otherwise the assistant is instructed not to invent business facts.
- Keep automation disabled while testing. Monitor conversations and provide a human handoff when a question needs judgement.

## Security and deployment notes

- Passwords are never stored in plain text.
- Provider tokens are encrypted at rest. Keep `TOKEN_ENCRYPTION_KEY` private and back it up securely. Losing it makes stored provider tokens unrecoverable.
- Sessions are stored in SQLite, not the in-memory Express session store.
- Use HTTPS in production. Set `NODE_ENV=production`, a strong `SESSION_SECRET`, and `TOKEN_ENCRYPTION_KEY`.
- Protect your database backups and environment variables. Never commit `.env`, access tokens or webhook secrets.
- For larger production workloads, use managed PostgreSQL, a durable job queue, monitoring and automated backups.
- Follow provider policies, consent requirements, messaging windows and template rules. Do not send unsolicited bulk messages or automate personal accounts through unofficial methods.

## Checks

```bash
npm run check
```

The check script validates backend and browser JavaScript syntax.
