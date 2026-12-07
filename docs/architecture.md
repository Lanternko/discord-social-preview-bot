# Architecture

CommonJS modules under `src/`. Entry point is [src/index.js](../src/index.js); everything else is a focused module.

## Module groups

- **Bootstrap** — [index.js](../src/index.js) wires Discord client, intents, and the `messageCreate` dispatcher. ~150 lines, no business logic of its own.
- **Config** — [config.js](../src/config.js) reads every env var and exports the constants (`FIXER_*`, `AI_*`, timeouts, default persona). One source of truth; nothing else touches `process.env`.
- **URL plumbing** — [url-routing.js](../src/url-routing.js) handles host sets, `normalizeUrl`, `extractSupportedUrls`, `isXxxUrl` predicates, and `replaceHostFixer` / `buildFallbackUrl`. [utils.js](../src/utils.js) holds `trimDescription` / `pickRandom`.
- **Probe** — [probe.js](../src/probe.js) owns the Threads metadata chain: [threads-graphql.js](../src/threads-graphql.js) first (Meta's own GraphQL endpoint — no browser, no DOM race), Playwright subprocess second, both normalized to one shape and cached. It wraps that subprocess via `execFile`. The actual browser code lives in [threads-probe.cjs](../src/threads-probe.cjs) — kept CommonJS because it must run in its own process (Playwright's `chromium.launch` blocks the Discord event loop).
- **Embeds** — [embeds.js](../src/embeds.js) is the single home for `EmbedBuilder` factories (Threads / Bahamut / PTT / Bilibili).
- **Fetch fast paths** — [ptt-fetch.js](../src/ptt-fetch.js) and [bahamut-fetch.js](../src/bahamut-fetch.js) parse an article straight out of its static HTML (no browser); both platforms are server-rendered. Each platform module tries the fast path first and only falls back to the probe on a miss, and each parser deliberately mirrors its `readXxxMetadata` counterpart in the probe so both paths return one shape. The `innerText` / `querySelector` approximations they share live in [html-text.js](../src/html-text.js).

- **OG fallback** — [og-fallback.js](../src/og-fallback.js) is the lightweight HTTP fetch + OG meta parser, plus a generic embed builder. Used by `checkAndHandleEmptyEmbeds` as the last layer before delete. No Playwright — plain `fetch` + regex over `<head>`. Streams responses with a `</head>` early-bail to keep latency low.
- **Platforms** — [platforms/](../src/platforms/) holds one builder per platform (`threads.js`, `instagram.js`, `bilibili.js`, `bahamut.js`, `ptt.js`). Each returns a `{ content?, embeds?, fallbackContent?, embedFallback?, recoverUrls?, recoverEmbedOptions?, sourceUrl? }` payload. `recoverUrls` is the OG-fallback layer — list of URLs whose HTML to fetch + parse for OG tags when both primary and secondary fixer unfurl empty.
- **Preview dispatcher** — [preview.js](../src/preview.js) `buildPreviewPayloads` runs all per-URL builders in parallel via `Promise.all`. Per-platform branches dispatch to the correct builder; URL-only platforms (X/Reddit/Pixiv/Bluesky/Facebook) all share `buildSimpleFixerPayload` which always populates `recoverUrls`. The `if` ladder inside each platform builder is what's load-bearing — see [routing.md](routing.md).
- **Discord I/O** — [discord-io.js](../src/discord-io.js) handles send/suppress/empty-embed/dedup state/permissions. `resolveOutgoing` resolves a payload's optional `videoAttachment` (download + upload the mp4 as a file) right before sending.
- **Video** — [video.js](../src/video.js) downloads a Threads mp4 and hands back a Discord attachment, gated by a size cap, a global concurrency cap, a per-fetch timeout, and an optional guild allowlist. Returns null → caller falls back to the fixer chain.
- **Reaction delete** — [reaction-delete.js](../src/reaction-delete.js) is the `messageReactionAdd` handler: a 🗑️ reaction on one of 西寶's own messages deletes it, authorized by the link poster (via the reply reference) or a `ManageMessages` mod. No persistent state. See [routing.md](routing.md).
- **Guild welcome** — [guild-welcome.js](../src/guild-welcome.js): on `guildCreate` 西寶 posts a fixed self-intro (system channel, else top-most text channel she can post in). Fixed text, not an AI call — must work with the chain dead and must not spend the new guild's quota. Grep `[welcome]`.
- **Presence** — [presence.js](../src/presence.js): 西寶's custom status 「正在陪 N 個伺服器聊天」. Set on ready + `shardReady`, re-applied every 10 min, and debounced (30 s) on `guildCreate`/`guildDelete` to stay under the presence rate limit. Grep `[presence]`.
- **Mention** — [mention.js](../src/mention.js) is the `@西寶` dispatcher (抽籤 / 道歉 / AI / hardcoded fallback). See [persona.md](persona.md).
- **Stickers** — [stickers.js](../src/stickers.js) is the sticker half that touches Discord + disk: it merges the current guild's stickers (sent by id) with 西寶's own image library under `assets/stickers/` (sent as an attachment, because Discord has no application-owned sticker API) into one catalog, and turns a picked entry into the send payload. The pure prompt/parse half is [ai/sticker-resolver.js](../src/ai/sticker-resolver.js). See [persona.md](persona.md).
- **Slash commands** — [commands.js](../src/commands.js) registers and handles `/servers`, `/ai-tier`, `/language`, `/ai-key`, `/memory`, `/schedule`, and the opt-in `/voice`. [language-store.js](../src/language-store.js) persists `/language` to `data/language-settings.json`; the language catalog + persona block live in [reply-language.js](../src/reply-language.js). [tier-store.js](../src/tier-store.js) persists `/ai-tier` to `data/tier-settings.json`; [tier-config.js](../src/tier-config.js) does lookup + persona overlay (`getTierConfig(guildId)`).
- **Voice reply** — [voice-reply.js](../src/voice-reply.js) adapts a slash interaction to the existing AI chain but supplies a complete bilingual spoken persona, excludes text-chat history, deliberately disables memory writes, and explicitly keeps DeepSeek V4's regular `high` thinking policy. It still injects familiarity, personal/guild memory, and recent group context, with explicit answer-the-question rules. The public transcript is Traditional Chinese while the semantically equivalent TTS script is natural Japanese; malformed plain Chinese output gets one context-free Japanese translation pass. The transcript is posted first, then [tts-client.js](../src/tts-client.js) calls local Irodori and [voice-message.js](../src/voice-message.js) sends Discord's raw `IS_VOICE_MESSAGE` payload. The existing mention path remains text-only.
- **Message provenance** — [message-provenance.js](../src/message-provenance.js): pointer from each scheduled post (daily recap / bedtime story + its chat ingredients / its quiz) to what it was written from, as short snapshots in `data/message-provenance.json` (7-day TTL). The scheduler records it after sending; when an `@西寶` reply chain (up to 3 hops) leads back to such a post, `generateAIReply` injects the sources ranked by overlap with the reply, so she answers from the originals instead of from her own summary. A source that is itself a post with provenance (recap → quiz → story) is followed one hop. Erased with the guild / member (data-erasure.js). Grep `[provenance]`.
- **AI subsystem** — [ai/](../src/ai/) is its own world. See [ai-providers.md](ai-providers.md) for the chain shape and circuit breaker.

## src/ai/

- [persona.js](../src/ai/persona.js) — `AI_PERSONA` template + `buildUserTurn` + OpenAI/Gemini message format helpers.
- [memory.js](../src/ai/memory.js) — per-channel conversation history + sweep timer.
- [providers.js](../src/ai/providers.js) — `callDeepSeek` / `callGroq` / `callGemini` + `withAbortTimeout` + `parseRetryAfterMs` + `ok` / `fail` result helpers.
- [circuit.js](../src/ai/circuit.js) — provider circuit breaker (`isProviderAvailable` / `recordProviderFailure` / cooldown lookup). Stops the chain from re-trying a known-broken provider every call.
- [group-context.js](../src/ai/group-context.js) — fetches recent non-bot messages and formats them into a `## 最近群組對話` user-role context turn for 標準 / 精細 plans.
- [emoji-resolver.js](../src/ai/emoji-resolver.js) — guild + application-owned custom emoji: name→id map, the prompt table (with meaning inference and the 30-day 【新】 tag), and `:name:` → `<:name:id>` post-processing.
- [sticker-resolver.js](../src/ai/sticker-resolver.js) — pure sticker prompt table + `[貼圖:名字]` extraction. No discord.js, no fs.
- [memory-details.js](../src/ai/memory-details.js) — second memory tier: picks which detail-pool entries a reply sees (message overlap, or the whole pool on a 「你記得我什麼」 recall question). See [ai-providers.md](ai-providers.md).
- [chain.js](../src/ai/chain.js) — `buildAIProviderChain` + `runProviderChain` + `generateAIReply`. Single entry point for `@西寶` AI replies.

## src/ tree (full)

```
src/
├── index.js              # Client init, event handlers, dispatcher (~150 lines)
├── config.js             # All env vars + constants
├── url-routing.js        # Host sets, normalizeUrl, extractSupportedUrls, isXxxUrl, fixers
├── utils.js              # trimDescription, pickRandom
├── probe.js              # Threads metadata chain (graphql → playwright) + cache
├── ptt-fetch.js          # PTT metadata via plain fetch (fast path, no browser)
├── bahamut-fetch.js      # Bahamut metadata via plain fetch (fast path, no browser)
├── html-text.js          # innerText/querySelector approximations shared by both
├── threads-graphql.js    # Threads metadata via Meta's GraphQL API (fast path)
├── embeds.js             # All EmbedBuilder factories
├── platforms/
│   ├── threads.js        # buildThreadsPayload — multi-image, video, single, fallback
│   ├── instagram.js      # buildInstagramPayload — story owner detection + ddinstagram
│   ├── bilibili.js       # buildBilibiliPayload — b23.tv expansion + vxbilibili
│   ├── bahamut.js        # buildBahamutPayload — playwright probe + custom embed
│   └── ptt.js            # buildPttPayload — fetch fast path → probe + custom embed
├── preview.js            # buildPreviewPayloads — top-level platform dispatcher
├── discord-io.js         # send/suppress/empty-embed/dedup state/permissions
├── video.js              # download mp4 → Discord attachment (size/concurrency/timeout/allowlist guards)
├── ai/
│   ├── persona.js        # AI_PERSONA + buildUserTurn + message format helpers
│   ├── memory.js         # Per-channel conversation history + sweep timer
│   ├── memory-details.js # Long-term memory tier 2: relevant / recall details
│   ├── providers.js      # callDeepSeek/callGroq/callGemini + ok/fail/parseRetryAfterMs
│   ├── circuit.js        # Per-provider cooldown state (isProviderAvailable / recordProviderFailure)
│   ├── group-context.js  # Recent non-bot messages → user-role context turn (standard/detailed)
│   ├── sticker-resolver.js # 貼圖 prompt table + [貼圖:名字] extraction (pure)
│   └── chain.js          # buildAIProviderChain + runProviderChain + generateAIReply
├── mention.js            # @西寶 dispatcher (抽籤 / 道歉 / AI / hardcoded fallback)
├── stickers.js           # 貼圖 catalog (guild stickers + assets/stickers/) → send payload
├── reaction-delete.js    # 🗑️ reaction on 西寶's own message → delete it (poster or ManageMessages)
├── presence.js           # custom status: live guild count, debounced on join/leave
├── guild-welcome.js      # guildCreate → fixed self-intro in system/first postable channel
├── commands.js           # Slash commands (/servers, /ai-tier, /ai-key, /memory, /schedule)
├── tier-store.js         # Per-guild /ai-tier persistence (data/tier-settings.json)
├── message-provenance.js # Scheduled post → the material it was written from (data/message-provenance.json)
├── data-erasure.js       # Erase one member's / one guild's stored data across every store
├── data-retention.js     # Daily sweep: turn-log age limit, erase guilds the bot left ([retention])
├── guild-departure-store.js # When the bot left each guild (data/guild-departures.json)
├── language-store.js     # Per-guild /language persistence (data/language-settings.json)
├── reply-language.js     # /language catalog + persona/story language snippets
├── system-text.js        # Fixed bot text per /language (t(key)) + per-event language context
├── tier-config.js        # Tier lookup + persona overlay — getTierConfig(guildId)
└── threads-probe.cjs     # Playwright subprocess (CJS — runs in own process)
```

## Log prefixes

All scoped — grep one to isolate a subsystem:

`[preview]` · `[threads-meta]` · `[threads-gql]` · `[ai]` · `[group-context]` · `[probe]` · `[permissions]` · `[mention]` · `[commands]` · `[delete]` · `[sticker]` · `[emoji]` · `[presence]`

## Smoke tests

Three layers, all in [scripts/](../scripts/) — see [scripts.md](scripts.md):

- `scripts/smoke.js` — pure functions (URL routing, persona, group-context formatting, tier lookup).
- `scripts/routing-smoke.js` — platform payload builders with mocked probe (catches Threads branch-order regressions).
- `scripts/smoke-ai-circuit.js` — AI provider chain + circuit breaker behaviour.

Run all three with `npm test`.
