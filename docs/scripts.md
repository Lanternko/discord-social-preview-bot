# Smoke tests

在獨立工作樹使用 Node 24+ 和 `npm ci`，測試清單以 [package.json](../package.json) 為準。測試可能寫入相對工作目錄的 `data/`，不可連結正式資料、使用正式金鑰或將測試資料帶入部署。

`node scripts/check-docs.js` 獨立檢查文件連結與架構索引，CI 也會執行。

## SQLite 儲存及離線遷移

`npm run test:sqlite` 使用合成的七份 JSON、臨時資料目錄及獨立 SQLite 檔案，驗證預演、匯入、重啟、停用名單、配對與來源索引。測試用 SQLite 觸發器注入刪除錯誤並比較完整資料列，再檢查巢狀回滾、提交後快取清除、每頻道上限與過期清理。其他煙霧測試使用 `:memory:` 或臨時資料庫。

[遷移工具](../scripts/migrate-to-sqlite.js) 支援 `--data-dir 目錄`、`--dry-run`、`--verify`。沒有指定目錄時讀取專案的 `data/`，輸出採用程序的 `XIBAO_DB_PATH` 或預設路徑。指定目錄時輸出固定為該目錄下的 `xibao.sqlite`。工具不讀取 `.env`。測試的 `--force` 只略過 Bot 行程檢查，仍拒絕重複匯入或覆蓋已有資料的資料庫。詳見[部署流程](deploy.md#離線遷移至-sqlite)。

[個人檔案重整](../scripts/redistill-profiles.js)與[群組摘要重整](../scripts/redistill-guild-profiles.js)透過 SQLite 列舉伺服器。重整會使用模型，與資料移轉分開執行。

## 記憶功能

`npm run test:memory` 在臨時目錄用合成訊息測試刪除、停用、重啟、事件、撤權、改寫逾時與查詢資料邊界。

`npm run eval:recall` 執行[離線召回評測](../scripts/eval-recall.js)，已納入 `npm test`。100 題有答案的查詢在接近 500 筆發言的同一頻道內競爭，分項計算前三名包含正解的比例。另有 20 題權限、期限與刪除測試，要求零洩漏。輸出本機 p50 和 p95 毫秒數，p95 須低於 50 ms。支援 FTS5 的主機也會另測純 JavaScript 路徑。數字只代表合成測試，未包含 Discord 或模型的網路延遲。

## `npm test` runs all of them

```bash
npm test            # all layers, sequentially, fail-fast
npm run test:pure   # scripts/smoke.js
npm run test:routing # scripts/routing-smoke.js + scripts/smoke-spoiler.js
npm run test:circuit # scripts/smoke-ai-circuit.js
npm run test:voice   # scripts/smoke-voice.js
npm run test:browser # scripts/smoke-browser-pool.js
npm run test:persona # scripts/eval-persona.js
npm run test:sqlite  # scripts/smoke-sqlite.js
npm run test:skills  # scripts/smoke-skills.js
npm run test:translation # scripts/smoke-translation.js
npm run test:repost  # scripts/smoke-repost.js
npm run test:video   # scripts/smoke-video.js
```

## 人格檢查

[人格檢查](../scripts/eval-persona.js)預設離線驗證模板、語氣規則、32 題合成情境與計分邏輯。[多輪題目](../scripts/persona-review.js)含同一句「好啊」回不同人、換人接話、自嘲時求助、收尾與互動偏好。token 估算用 UTF-8 位元組數除以 3 向上取整。

1. `node scripts/eval-persona.js --blind 新目錄` 會呼叫至少兩個已設定的模型並產生費用。每題打亂回答順序，評分者只看 `review.jsonl`，保管者另存 `key.jsonl`。題目的 `history` 每組依序是發言者、提問、西寶的回覆，`group` 第三欄是回覆的訊息編號（從 1 起算）。`expect` 只給評分者。
2. 只改 `scores` 內的四個分數，按接話正確、情緒分寸、角色自然、格式長度逐項給 0（明顯錯誤）、1（部分符合）或 2（符合）。模型未回覆的欄位保留 `null`。回覆是模型原文，收尾可接受合適的反應標記。
3. 填完再由保管者執行 `node scripts/eval-persona.js --score 已填分目錄`。報表分開列出平均分、未回覆數與規則提示的待複核數。未回覆不列入平均，漏評、重複題號或回覆錯位會阻止計分。

[回覆耗時統計](../scripts/chat-timing.js)可讀入含 `[chat-timing]` 的記錄。欄位見[供應商說明](ai-providers.md)。

## scripts/smoke.js — pure functions

包含純函式與資料儲存測試。按表情的去重及數量限制查 `extractReactions`。

| What it covers | Module |
|---|---|
| `normalizeUrl` strips universal + host-gated tracking params | [url-routing.js](../src/url-routing.js) |
| `extractSupportedUrls` filters & dedups | [url-routing.js](../src/url-routing.js) |
| `replaceHostFixer` / `buildFallbackUrl` | [url-routing.js](../src/url-routing.js) |
| `isThreadsUrl` / `isInstagramUrl` / `isInstagramStoryUrl` / `extractInstagramStoryOwner` / `isBilibiliUrl` / `isBahamutUrl` / `isPttUrl` / `extractBilibiliBvid` | [url-routing.js](../src/url-routing.js) |
| `shouldIgnoreMessage` (bot author + ignore markers) | [url-routing.js](../src/url-routing.js) |
| `trimDescription` / `pickRandom` | [utils.js](../src/utils.js) |
| `buildUserTurn` (`<sender name="..."/>` wrapping, name fallback ladder, empty-text placeholder) | [ai/persona.js](../src/ai/persona.js) |
| `buildOpenAIMessages` / `buildGeminiContents` (role mapping `assistant→model`) | [ai/persona.js](../src/ai/persona.js) |
| `formatGroupMessage` / `buildGroupContextBlock` (group-context formatting) | [ai/group-context.js](../src/ai/group-context.js) |
| `isValidTier` | [tier-store.js](../src/tier-store.js) |
| `buildPersonaFromTemplate` placeholder substitution | [tier-config.js](../src/tier-config.js) |
| `getTierConfig` defaults to `brief` for missing guildId | [tier-config.js](../src/tier-config.js) |
| `parseOgFromHtml` extracts og:* / twitter:* / `<title>` (incl. reverse attr order, HTML entities) | [og-fallback.js](../src/og-fallback.js) |
| `decodeHtmlEntities` covers named + decimal + hex entities | [og-fallback.js](../src/og-fallback.js) |
| `hasUsefulMetadata` / `buildGenericFallbackEmbed` | [og-fallback.js](../src/og-fallback.js) |
| `buildFallbackUrl` `redd.it` / `old.reddit.com` route to `rxddit` (regression) | [url-routing.js](../src/url-routing.js) |
| `isTrashEmoji` matches 🗑️ with/without the FE0F variation selector | [reaction-delete.js](../src/reaction-delete.js) |

**When to run**: every refactor touching URL handling, persona/template wiring, tier lookup, or group-context formatting. Cheap enough to run on every save.

## scripts/routing-smoke.js — payload builders with mocked probe

Mocks [probe.js](../src/probe.js) `fetchThreadsMetadata` / `fetchPageProbeMetadata` and `global.fetch` (for Bilibili API + b23.tv expansion + Instagram display-name probe), then asserts the shape of the payload returned by each builder.

**Why this layer exists**: in PR #15 a Threads `if`-ladder reorder slipped past pure-function smoke twice — pure tests don't reach `buildThreadsPayload` and there's no way to test branch order without simulating probe metadata.

Branches covered:

- **Threads** — text-only / `twitterCard=summary` with image / multi-image (3 / 5+ / fallback when `imageCount > images.length`) / **MIXED** (multi-image AND video → carousel wins, NOT video fixer — the regression hard-assert) / video-only / **VIDEO-NO-IMAGE** (video with `image=null` MUST still route to fixer chain — regression hard-assert) / single image / generic fallback / probe error (now exposes secondary fixer + `recoverUrls`).
- **Bahamut** — normal / restricted with public title/desc → embed with login notice / restricted with no usable metadata → fixer fallback / probe error.
- **PTT** — normal / probe error.
- **Instagram** — post (primary fixer + `fallbackContent` + `embedFallback` + `recoverUrls`) / story with display-name probe failure / story with display-name probe success.
- **Bilibili** — API success → custom embed (no URL) **+ `videoAttachment`** (media.vxbilibili mp4 constructed from the BVID, MIXED-style playable video) / API failure → vxbilibili URL with `recoverUrls`.
- **Preview dispatcher** ([preview.js](../src/preview.js)) — twitter / **redd.it short** / pixiv / bluesky / facebook all carry `recoverUrls` + `sourceUrl`; multi-URL parallel preserves order.
- **Sticker send** ([mention.js](../src/mention.js) `sendAIReply`) — the `[貼圖:名字]` → outgoing-payload matrix with a mocked `message.reply`: guild sticker → `stickers:[id]` + surviving text / library sticker → `files:[…]` with **no** content / plain reply untouched / a failed sticker send retries text-only (the reply must survive) / an invented name never reaches the channel / a reply that was *only* a bad token falls back to a spoken line. Lives here because the decision is about which send shape goes out, not about a pure return value.
- **Reaction delete** ([reaction-delete.js](../src/reaction-delete.js)) — `handleReactionDelete` authorization matrix with mocked Discord objects (fetchReference / member fetch / permissionsFor): link poster deletes / random user can't / `ManageMessages` mod can / never deletes a non-西寶 message / ignores non-🗑️ / ignores bot reactors. Lives here (not pure smoke) because the auth path needs async Discord I/O.

**When to run**: any reorder of the `if` ladder in `buildThreadsPayload`, any change to `buildPreviewPayloads` dispatch order, any new branch in a platform builder, or any change to `reaction-delete.js` authorization.

## scripts/smoke-repost.js — 海巡警察

`npm run test:repost`。用假的 Discord 物件驗證貼文比對、開罰條件、頻道可見範圍、重複事件、過期與刪除。改 `repost-police.js`、`repost-store.js` 或 `/repost-police` 時執行。

## scripts/smoke-video.js — Reel 上傳與影片問答

`npm run test:video`。假的 yt-dlp、ffmpeg 與 API，驗證網址白名單、下載快取與清理、子程序拿不到金鑰、Reel 失敗時退回 viewer、從回覆找影片、看不到時照實說，以及只有提問且額度未用完才會下載。改 `social-video.js`、`video.js` 或 `ai/video-context.js` 時執行。

## scripts/smoke-ai-circuit.js — AI chain + circuit breaker

Pure unit tests for the AI subsystem's contract — no real provider calls, builds fake `chain` arrays with stubbed `call` functions and asserts state transitions.

Covered:

- `parseRetryAfterMs` — integer seconds, fractional seconds (floor), HTTP-date, missing header, garbage value.
- `ok(text)` / `fail(kind, extra)` result helpers.
- `getCooldownMs` per `kind` (auth 10 min, rate_limit honours retryAfterMs, timeout/network/server 60 s, queue_exceeded 30 s, empty/bad_request 0 ms, unknown 30 s). 實際是否套用冷卻另見 [連續逾時規則](ai-providers.md#circuit-breaker)。
- `isProviderAvailable` / `recordProviderSuccess` / `recordProviderFailure` state transitions, `failCount` increments, `cooldownRemainingMs`.
- `runProviderChain` — first ok wins; cooling-down provider is skipped; failure cascades to next provider; chain-all-fail returns `null`; chain-all-cooling returns `null` *and calls nothing*; `empty` failure does NOT cool the provider (still callable next call).

**When to run**: any change to `chain.js`, `circuit.js`, `providers.js` failure classification, or the `ok` / `fail` shape.

## What none of these cover

- Real network calls (DeepSeek / Groq / Gemini, fixer hosts, Discord gateway).
- Discord permission edge cases — exercised manually in a test channel.
- Playwright probe behaviour against real Threads / Bahamut / PTT pages — exercised manually before merging probe changes.

## scripts/app-emoji.js — 素材庫管理（not a test）

Manages 西寶's application-owned emoji library (the 2000-slot one that doesn't touch any server's 50-100 emoji budget). Talks REST only — no gateway login, so it's safe to run while the bot is up.

```bash
node scripts/app-emoji.js list                          # 現有 emoji + 用途推導結果
node scripts/app-emoji.js upload assets/emoji/          # 整個資料夾
node scripts/app-emoji.js upload a.png b.gif --dry-run  # 先看會發生什麼
node scripts/app-emoji.js delete Pepe_Cry
```

Filenames become emoji names (`[A-Za-z0-9_]`, 2-32 chars), ≤256 KB each, existing names are skipped. It warns on any name `emotionForName` can't read a meaning from — those emoji fall out of 西寶's prompt table after the 30-day 【新】 window. **Restart the bot** after an upload; the app-emoji cache is fetched once at `clientReady`. See [persona.md](persona.md).

If a regression slipped past all three smokes, the right move is usually adding a case to one of them — not adding a fourth script. Keep the count to three.

## scripts/smoke-skills.js — AI skill registry

Guards the natural-language prompt packs in [src/ai/skills/](../src/ai/skills/) — see [skills.md](skills.md).

| What it covers | Why |
|---|---|
| Story triggers fire on real requests (`講個故事`, `tell me a story`) | a dead trigger means the tuned spec silently never loads |
| Story triggers stay silent on commentary (`剛剛那個故事很好笑`) | a false positive makes her write 400 字 instead of chatting — the expensive direction |
| Chat pack keeps the spec (`## ` title, 150～300 字, 不准消音, cast size) | the whole point is reusing the tuned rules, not paraphrasing them |
| Chat pack points at `【最近群組對話】` and lifts its 「不要直接複述」 rule | without the lift, the group-context header forbids exactly what the story needs |
| Scheduled pack keeps bedtime framing and reads the buffet, not group context | the two modes must not bleed into each other |
| `buildBedtimeStoryPrompt` still composes spec + ingredients | splitting the builder must not change the nightly output |
| `buildSkillContext` returns null for a throwing skill | a broken skill must cost the skill, never the reply |
