# QuickFact WhatsApp Assistant

A separate WhatsApp group assistant. It is configured to answer short factual questions in one selected group only.

## What this version includes

- A simple status page at `/` with a refresh button.
- A health/status endpoint at `/health`.
- Automatic WhatsApp reconnection attempts after temporary disconnections, with increasing delays.
- Short factual answers in the configured WhatsApp group only.

## Important limits — please read

- The WhatsApp connection uses the **unofficial WhatsApp Web library** Baileys, not Meta's official WhatsApp Business Platform. It may disconnect and may expose the linked account to WhatsApp restrictions. Use cautiously.
- A response under 4 seconds is a target, not a guarantee. Network delays, provider queues, and web searches can exceed it.
- The bot does not reply until a specific group ID is configured.
- **Waking a sleeping Render service only starts the app process.** The app then attempts to reconnect to WhatsApp. Reconnection is not instantaneous or guaranteed; a new QR scan may be needed if the WhatsApp session has been logged out.
- **Important for Render Free:** its local filesystem is ephemeral. The `auth_info` login files may be lost when the free service is restarted or redeployed. If that happens, you may need to scan the QR code again. A status page cannot prevent this. Do not assume this is a reliable always-on WhatsApp host.

## Required accounts / keys

1. A Groq API key for answer generation.
2. A Tavily API key for current web information.
3. A host that supports a Node.js process and outbound WebSocket connections.
4. A WhatsApp account to link. The bot sends replies from the linked account.

API providers may have free tiers, usage limits, or change their terms/pricing. Keep API keys and WhatsApp QR codes private. Add API keys through the host's environment-variable settings; do not put them in public code.

## Run locally

1. Install Node.js 20 or newer.
2. Copy `.env.example` to `.env`.
3. Add `GROQ_API_KEY` and `TAVILY_API_KEY`.
4. Run `npm install`, then `npm start`.
5. Scan the QR code using WhatsApp > Linked devices > Link a device.
6. Before selecting a group, keep `TARGET_GROUP_ID` blank. The terminal prints group IDs when messages arrive in groups.
7. Copy the intended group's ID into `TARGET_GROUP_ID` in `.env`, then restart.

## Render deployment

Create a **Web Service** from this project, use `npm install` as the build command and `npm start` as the start command, and add the environment variables from `.env.example` in Render's Environment settings. Render assigns the `PORT` automatically.

After deployment, open the service URL to see the QuickFact status page. Visiting the URL can wake a sleeping service; refresh the page to check the WhatsApp status. This is a manual wake/status page, not a guarantee of persistent WhatsApp connectivity.

## Configuration

- `GROQ_API_KEY`: required for AI answers.
- `TAVILY_API_KEY`: used for current-information searches.
- `TARGET_GROUP_ID`: the one WhatsApp group allowed to receive answers.
- `MAX_ANSWER_WORDS`: default 25.
- `SEARCH_TIMEOUT_MS`: default 1800 ms.
- `AI_TIMEOUT_MS`: default 2500 ms.
- `DRY_RUN=true`: logs answers without sending them.
