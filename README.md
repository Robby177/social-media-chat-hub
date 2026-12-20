# Social Media Chat Hub

A starter unified inbox for **WhatsApp Business Platform**, **Facebook Messenger**, and **Telegram**. It includes a web dashboard, webhook receivers, outbound messaging routes, SQLite message history, and optional AI auto-replies.

## Important limitations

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
4. Run:

```bash
npm install
npm start
```

5. Open http://localhost:3000 and sign in with your dashboard password.

## Configure channels

### Telegram

1. Create a bot using Telegram's official BotFather and copy its token into `TELEGRAM_BOT_TOKEN`.
2. Deploy the app at a public HTTPS URL.
3. Set the webhook (replace placeholders):

```bash
curl -X POST "https://api.telegram.org/botYOUR_TOKEN/setWebhook" \
  -H "content-type: application/json" \
  -d '{"url":"https://YOUR_DOMAIN/webhooks/telegram"}'
```

### WhatsApp and Facebook Messenger

1. Create/configure a Meta app and the relevant WhatsApp Business / Facebook Page products.
2. Set `META_PAGE_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID` (WhatsApp), and `META_VERIFY_TOKEN`.
3. Set the Meta webhook callback URL to `https://YOUR_DOMAIN/webhooks/meta` and use the same verify token.
4. Subscribe to the required Messenger and WhatsApp webhook fields and complete Meta's required app review / business verification steps.

This starter shares one Meta access-token variable for simplicity. Production deployments should separate tokens, validate Meta webhook signatures using `META_APP_SECRET`, add durable job processing, and implement provider-specific permission and error handling.

## AI replies

Set `OPENAI_API_KEY`, optionally set `OPENAI_MODEL`, and set `AUTO_REPLY_ENABLED=true` only after testing. The AI feature uses the recent conversation history. A human should monitor conversations and take over when needed.

## Deployment

Deploy to a Node.js host that supports persistent storage (the SQLite database is stored in `messages.db`). For production, use managed PostgreSQL, a persistent session store, HTTPS, webhook signature validation, secret management, backups, monitoring, and access controls. Do not commit `.env` or real tokens to GitHub.

## Pre-written reply rules

Sign in to the dashboard and use the **Pre-written replies** section to add rules. Enter a rule name, comma-separated keywords, a reply, and a channel (or All channels). When an incoming message contains one of the keywords, the matching enabled rule is sent first. If no rule matches, the app uses the AI fallback when `OPENAI_API_KEY` is configured. If no AI key is configured, unmatched messages are simply stored for a human to answer.

Set `AUTO_REPLY_ENABLED=true` in the server environment to activate both rule-based and AI replies. Keep it set to `false` while testing your channel connections and reply wording.
