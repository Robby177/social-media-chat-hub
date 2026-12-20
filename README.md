# Social Media Chat Hub

A multi-user unified inbox foundation for **WhatsApp Business Platform**, **Facebook Messenger**, and **Telegram**. It includes email/password registration, private workspaces, SQLite message history, reply rules, and optional AI auto-replies.

## Multi-user accounts\n\n- Users can register with an email address and a password of at least 12 characters, then sign in to their own workspace.\n- Passwords are stored as salted scrypt hashes. Message history and reply rules are scoped to the signed-in user.\n- Existing legacy records are assigned to the first existing user during migration. Set `OWNER_EMAIL` and `DASHBOARD_PASSWORD` before the first startup if you need to bootstrap an owner account.\n- `TOKEN_ENCRYPTION_KEY` is reserved for encrypted per-user provider credentials. Generate a random 32-byte key and keep it outside Git. Do not rotate it without re-encrypting stored credentials.\n- The current release does not yet provide complete per-user OAuth or token-based linking for every social platform. The channel cards are informational, not proof of a live connection.\n\n## Important limitations

- This is a starter application, not a finished connection to your personal social accounts.
- WhatsApp and Messenger require eligible Meta business assets, app setup, permissions, tokens, and webhook subscriptions. Personal-account scraping or unofficial automation is not supported.
- Telegram integration uses a Telegram bot. A bot can only message people who have started it (or otherwise made the bot available to the chat).
- Instagram messaging is not wired in this first version; it requires an eligible professional account and Meta permissions.
- AI auto-replies are disabled by default. Test carefully and disclose automation where appropriate.
- Use the platform's messaging windows, consent rules, templates, and policies. Do not send unsolicited bulk messages.

## Run locally

1. Install Node.js 20 or newer.
2. Copy `.env.example` to `.env`.
3. Set a strong `SESSION_SECRET` and `DASHBOARD_PASSWORD`.
4. Set `OWNER_EMAIL`, `DASHBOARD_PASSWORD`, and a long random `SESSION_SECRET` in `.env`. The owner account is bootstrapped on first startup; later users can register in the website.\n5. Run:

```bash
npm install
npm start
```

6. Open http://localhost:3000. Sign in with the bootstrap email/password or create a new account.

## Configure channels

### Telegram

1. Create a bot using Telegram's official BotFather and copy its token into `TELEGRAM_BOT_TOKEN`.
2. Deploy the app at a public HTTPS URL.
3. Set the webhook (replace placeholders):

```bash
curl -X POST "https://api.telegram.org/botYOUR_TOKEN/setWebhook" \
  -H "content-type: application/json" \
  -d '{"url":"https://YOUR_DOMAIN/webhooks/telegram","secret_token":"YOUR_TELEGRAM_WEBHOOK_SECRET"}'
```

### WhatsApp and Facebook Messenger

1. Create/configure a Meta app and the relevant WhatsApp Business / Facebook Page products.
2. Set `META_PAGE_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID` (WhatsApp), and `META_VERIFY_TOKEN`.
3. Set the Meta webhook callback URL to `https://YOUR_DOMAIN/webhooks/meta` and use the same verify token.
4. Subscribe to the required Messenger and WhatsApp webhook fields and complete Meta's required app review / business verification steps.

This starter supports separate `WHATSAPP_ACCESS_TOKEN` and `META_PAGE_ACCESS_TOKEN` values (WhatsApp falls back to the Meta token if its dedicated token is blank). Set `META_APP_SECRET` so incoming Meta webhooks are checked against their SHA-256 signature. Set `TELEGRAM_WEBHOOK_SECRET` and register it with Telegram when configuring the webhook. In production, use persistent session storage, durable job processing, managed database backups, and provider-specific permission/error handling.

## AI replies

Set `OPENAI_API_KEY`, optionally set `OPENAI_MODEL`, and set `AUTO_REPLY_ENABLED=true` only after testing. Add verified facts about your business to `AI_BUSINESS_CONTEXT`; without it, the assistant is instructed not to invent prices, hours, stock, delivery dates, or policies. Enabled keyword rules are checked before AI. If no rule matches, AI replies only when an API key is configured. A human should monitor conversations and take over when needed.

## Deployment

Deploy to a Node.js host that supports persistent storage (the SQLite database is stored in `messages.db`). For production, use managed PostgreSQL, a persistent session store, HTTPS, webhook signature validation, secret management, backups, monitoring, and access controls. Do not commit `.env` or real tokens to GitHub.

## Pre-written reply rules

Sign in to the dashboard and use the **Pre-written replies** section to add rules. Enter a rule name, comma-separated keywords, a reply, and a channel (or All channels). When an incoming message contains one of the keywords, the matching enabled rule is sent first. If no rule matches, the app uses the AI fallback when `OPENAI_API_KEY` is configured. If no AI key is configured, unmatched messages are simply stored for a human to answer.

Set `AUTO_REPLY_ENABLED=true` in the server environment to activate both rule-based and AI replies. Keep it set to `false` while testing your channel connections and reply wording.


## Automatic reply reliability

- Inbound event claiming and message persistence run in one SQLite transaction. If persistence fails, the event claim rolls back so a later webhook retry is not silently discarded.
- The dashboard avoids overlapping inbox refresh requests and displays whether automation is off, rules-only, or rules plus AI.
- `npm run check` runs Node's syntax checker against the backend and browser JavaScript.
- Production startup now refuses weak or missing `SESSION_SECRET` and `DASHBOARD_PASSWORD` values (minimum 16 characters).

- Inbound webhook message IDs are recorded so repeated provider webhook deliveries do not trigger duplicate replies.
- Webhook events are acknowledged quickly, and individual inbound messages are processed with error isolation.
- AI replies use recent conversation history, a conservative support prompt, short response limits, and request timeouts.
- Keyword rules are matched case-insensitively; comma-separated keywords are alternatives. The first matching enabled rule in creation order wins.
- Auto-replies are only sent when `AUTO_REPLY_ENABLED=true`. Leave this off until each channel and reply has been tested.
- Configure webhook secrets before production. If `META_APP_SECRET` is unset, Meta signature verification is only bypassed outside production; production requests are rejected.
