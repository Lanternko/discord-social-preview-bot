# AI Provider Architecture

## Entry point

`generateAIReply(message, userText)` in [src/ai/chain.js](../src/ai/chain.js) is the single entry point for `@西寶` AI replies. It builds a `userTurn` string via `buildUserTurn()` (from [src/ai/persona.js](../src/ai/persona.js)), resolves the guild's `/ai-tier`, builds a per-guild provider chain via `buildGuildChain()`, then iterates over that chain.

Provider implementations live in [src/ai/providers.js](../src/ai/providers.js); per-channel memory in [src/ai/memory.js](../src/ai/memory.js).

**First non-null reply wins.** On null/error, move to the next layer. Chain exhausted → returns `null` → mention handler falls back to hardcoded replies.

The chain is wrapped by a circuit breaker so a known-broken provider gets skipped (not re-called with an 8 s timeout) for the duration of its cooldown. See [Circuit breaker](#circuit-breaker) below.

## Per-guild chain

DeepSeek is selected per guild, then Kimi (when enabled) and the shared fallback chain are appended:

1. 入門 (`brief`) — `deepseek:<DEEPSEEK_MODEL_FREE>` using the owner `DEEPSEEK_API_KEY`, limited by `AI_FREE_DAILY_LIMIT` for guilds without `/ai-key` or whitelist.
2. 標準 / 精細 (`standard` / `detailed`) — `deepseek:<DEEPSEEK_MODEL>` using the guild `/ai-key`, or the owner key for `DEEPSEEK_PREMIUM_GUILD_IDS`.
   - A guild with its own `/ai-key` pays with it on every tier, 入門 included (no daily limit).
   - **Rejected guild key (401/402/403) → demoted to 入門.** `trackGuildKey` marks it in `data/guild-api-keys.json` (`rejectedAt`); `getTierConfig` then returns brief budgets (`demotedFrom` = stored tier) and the chain uses owner flash + daily limit. The stored tier is untouched. After `KEY_RECHECK_MS` (6 h) the key gets one real call again — success restores the tier, so a top-up heals itself; `/ai-key set` clears it at once. The channel gets a one-time `-#` notice. Grep `[ai-key]`.
   - The circuit breaker keys guild-key entries by `circuitKey` (`…:guild:<guildId>`), not by label — they all share one label, and keying on it let one dead key cool down every other guild's working key.
3. `kimi:<KIMI_MODEL>` — second-choice provider; removed entirely when `KIMI_ENABLED=false`.
4. `groq:llama-3.3-70b-versatile` — fast backup, 100k tokens/day free.
5. `groq:llama-3.1-8b-instant` — Groq-internal fallback, 500k tokens/day free, lower quality.
6. `gemini:gemini-2.0-flash` — last resort, has billing trap history (see below).

### GLM 鏈頭（`GLM_ENABLED`，預設關）

開啟後 `glm:<GLM_MODEL>`（Vercel AI Gateway，走 `callOpenAI` 帶 baseUrl/key 覆寫）排在 **owner 付費**的鏈頭：白名單（標準/精細）與入門免費 guild 變成 `glm → deepseek → kimi → fallback`。自帶 `/ai-key` 的 guild 不受影響（他們選的是 DeepSeek）。GLM 是 flat-rate，尖峰降級只移 DeepSeek，GLM 照樣在最前面。module-level 的 `AI_PROVIDER_CHAIN`（早安問候等排程）也以 GLM 開頭；recap / story 鏈不動。

- **為什麼**：2026-09-27 從 `data/ai-turn-log.json` 抽 20 題 prod 真實對話重播（同 persona、同前文），使用者盲投 GLM 11、deepseek-flash 3、平手 4。flash 冒簡體字、把 emoji 語法寫壞；GLM 的缺點是偶爾替西寶捏造親身經歷。
- **`GLM_TIMEOUT_MS` 12 s**（比 DeepSeek 的 40 s 短很多）：盲測裡 GLM 也會 25 s 逾時，卡住時要快點交給 DeepSeek。逾時第一次只記 strike，連兩次才冷卻 60 s。
- **`GLM_HEDGE_MS` 6 s 對沖**：GLM 6 秒還沒回，就同時打鏈上的下一層（DeepSeek），誰先回 ok 就用誰；輸的那個照樣跑完並記進 circuit breaker。兩個都失敗就從下一層之後繼續。下一層正在冷卻就不對沖。GLM 慢是 gateway 抖動（2026-12-07：帶群組上下文 p90 9 s、14% 撞 12 s 逾時），等下去只是讓人白等。約一成呼叫會多花一次 DeepSeek。設 0 關閉。grep `[ai] hedge`。
- 付費走 Vercel 儲值額度，額度用完 gateway 回 402 → 歸類為 `auth`（冷卻 10 分鐘），鏈自動落到 DeepSeek。grep `glm:`。

### GLM 走哪個 Gateway 供應商（`GLM_PROVIDER_ORDER`，預設 `relace,gmicloud,pareto`）

同一個 `zai/glm-5.3-flash`，Vercel 上有多家代管，價差 5 倍。`callOpenAI` 收到 `gatewayOrder` 時送 `providerOptions.gateway.order`：先試這幾家，掛了 Gateway 照樣切到別家（是 `order` 不是 `only`）。不設的話 Gateway 自己挑，2026-11-09 挑到 baseten（約 relace 的 5 倍）。

- **2026-11-09 實測**（同 persona、6 題聊天、每題約 1.9k input）：relace $0.068／千則、gmicloud $0.075、pareto $0.079、deepinfra $0.10、novita $0.12（還冒了一個簡體「过」）、zai 官方約 5 倍。
- **尖峰不影響**：DeepSeek 的 2 倍尖峰價是它自家 API 的規則；GLM 不分時段。DeepSeek 經 Gateway 的代管（deepinfra $0.10/$0.29、pareto $0.08/$0.30）離峰也比 GLM relace（$0.03/$0.08）貴 2～3 倍，所以順位不分尖峰離峰都是 GLM 在前、DeepSeek 在後。
- 清成空字串 = 回到 Gateway 預設路由。
- **實際用了哪家**：GLM 每次回應的 `[ai] provider=glm:... host=<家>` 會帶 Gateway 實際選的供應商。欄位路徑沒有文件，`callOpenAI` 試了幾個常見位置；都撈不到時印 `host=?`，並且只印一次 `[ai] gateway host not found; payload keys=...`，照那行補路徑。

### 尖峰時段降級（`AI_PEAK_PREFER_FALLBACK`，預設開）

DeepSeek 在自己的尖峰時段收**雙倍**價錢，所以尖峰期間**用 owner key 的 DeepSeek entry 會被移到鏈尾**，改由 flat-rate 的 fallback（luna）先跑。DeepSeek 沒有被移除——上面全掛了還是會打到它，只是不再是預設花錢的那一層。

- **時段以 UTC 為準**：`Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through Friday`（[DeepSeek pricing](https://api-docs.deepseek.com/quick_start/pricing)）。換算台北是平日 09:00–12:00 與 14:00–18:00，但實作**刻意不寫死本地時間**：計費依據是 UTC，寫成本地時間會在主機時區改變時無聲飄掉。判斷在 [src/ai/peak-hours.js](../src/ai/peak-hours.js)。
- **自帶 key 的 guild 與白名單都不降級**。自帶 key 是他們自己付錢、自己選 DeepSeek；白名單是 owner 刻意要養的伺服器，降級等於把它交給 Luna（2026-09-27 搖E露營一天 33 則有 19 則是 Luna 回的，群友直接說「變笨」）。只有免費 guild 的 owner-key flash 會被移到鏈尾。
- **降級期間照樣扣 `AI_FREE_DAILY_LIMIT`**。額度計的是「一則回覆」，不是「一次 DeepSeek 呼叫」——尖峰先跑的 Luna 一樣是 owner 付錢（2026-09-27 前只扣 DeepSeek entry，額度用完的 guild 就在 Luna 上無限聊）。
- log 只在**狀態切換時**各印一行（`[ai] deepseek peak window on/off`），不是每則回覆都印。
- 排程任務（daily recap / bedtime story / morning greeting）走的是 module-level 的 `AI_PROVIDER_CHAIN` / `STORY_PROVIDER_CHAIN`，**不受影響**；它們的排程時間（台北 08:00 / 19:00 / 22:00 → UTC 00:00 / 11:00 / 14:00）本來就全部落在離峰。

### 額度與全域保險絲

owner 付錢的回覆（免費 guild＋白名單）**每則回覆計一次**，不管最後是哪一層回的：

- 免費 guild 每天 `AI_FREE_DAILY_LIMIT`（20）次；白名單不受這個限制。
- 全部 owner 付費回覆加總每天 `AI_OWNER_DAILY_LIMIT`（1500）次——這是 owner 帳單的保險絲，白名單也算在內。自帶 key 的 guild 不計、不擋。
- 超過任一條 → 鏈是空的（連 vision 都不打），`generateAIReply` 直接回 `QUOTA_REPLIES` 裡的罐頭句（西寶口吻＋一行 `-#` 說明是哪個額度、怎麼解除），零成本。log：`[ai] guild=… hit daily limit` / `[ai] owner daily limit hit`。
- 計數跟每日重置同一份 `data/ai-daily-usage.json`（台北 0 點），全域那列的 key 是 `__owner_total__`。
- 背景工作（profile sweep）用 `metered: false` 建鏈，不吃額度。

## DeepSeek 現役 model（2026-09-21 實測）

`/models` 只剩兩個 id，舊的 `deepseek-chat`、`deepseek-v4-flash`、`deepseek-v4-flash-vision-exp` 全數下架——這是 vision entry 長期 404、免費層打不到模型的真正原因。

| | `deepseek-flash`（V4.1-Flash） | `deepseek-v4-pro`（V4-Pro-0813） |
|---|---|---|
| 吃圖 | ✅ | ❌ |
| 價格（離峰 in/out，每 1M） | $0.15 / $0.60 | $0.66 / $1.98 |
| 實測延遲（同 persona、同題目） | 2.1 / 3.4 / 4.5 s | 15.5 / 24.8 / 39.4 s |
| prod 歷史（1105 次 v4-pro 呼叫） | — | 平均 20.4 s，**27% 超過 25 s 逾時線**（bot.log 有 188 次 deepseek timeout） |
| thinking | 預設開，可 `thinking:{type:"disabled"}` | 同左 |

**為什麼主力換成 flash（2026-09-21）**：v4-pro 的 39 s 那題在線上會直接撞 `AI_TIMEOUT_MS=25000` 逾時、掉到下一層，等於花了 pro 的錢拿 luna 的回答。品質方面重跑了當初讓 pro 勝出的「模仿語氣」題：這次**反而是 pro 照抄範例句**（原句 "欸不是/這個真的假的啦/但沒事了各位/懂?" 幾乎原封不動搬回來），flash 用同樣語氣造了新句子。當初的結論是拿 V3.2 的 `deepseek-chat` 比的，換代之後不成立了。要換回去只改 `.env` 一行 `DEEPSEEK_MODEL=deepseek-v4-pro`。

> 待辦（未做）：`AI_PEAK_PREFER_FALLBACK` 當初是為了避開 v4-pro 的尖峰成本才把 DeepSeek 移到鏈尾，flash 便宜 4 倍之後這個取捨值得重新評估。

## 圖片辨識（DeepSeek vision）

DeepSeek 2026-08-21 開的那個實驗性 endpoint `deepseek-v4-flash-vision-exp` 已經下架（2026-09-21 查 `/models` 只剩兩個 id），現在吃圖的是 **`deepseek-flash`**（V4.1-Flash；`deepseek-v4-pro` 純文字不吃圖）。實測 `thinking:{type:"disabled"}` 在 flash 上照樣有效，15 個 token 就正確描述完一張圖。（[docs](https://api-docs.deepseek.com/guides/vision/)）實作在 [src/ai/vision.js](../src/ai/vision.js)，鏈的組裝在 `buildVisionEntry`（[chain.js](../src/ai/chain.js)）。

**vision 是插在鏈頭，不是取代鏈。** 鏈頭依序是 DeepSeek vision → **Luna vision**（`openai:<OPENAI_MODEL>:vision`，2026-10-07 加；之前 DeepSeek vision 一失敗——guild 金鑰 401、25 s 逾時——圖就只剩瞎的層能接，bot.log 有 33 則附圖訊息是 Luna 盲回的）。這兩層之後每一層都是瞎的，所以：

- 圖片以 OpenAI 相容的 content block（`{type:"image_url", image_url:{url}}`）掛在**最後一個 user turn** 上，而且只用 `overrides.images` 傳進 `callDeepSeek`——`turns` 本身永遠是純字串，否則同一個陣列丟給下游純文字 endpoint 會直接 400。
- **我們自己下載圖，送 base64 data URL，不把連結丟給 DeepSeek。** DeepSeek 是支援外部 URL，但它得自己去抓：實測（2026-09-10）連一個普通的公開圖片 URL 都回 `Failed to download image`，而 Discord CDN 連結還多了簽章與過期。連結路徑會用我們看不到也重試不了的方式壞掉。下載失敗 → 那張不送 → 全部失敗就等於沒有圖，退回瞎的文字鏈。
- **thinking 一律關（`thinking:{type:"disabled"}` + headroom 0）。** 實測同一張圖：thinking 開著時燒掉 300+ 個 `reasoning_content` token 然後回**空字串**；關掉之後 1.8 s 正確描述。看圖是用看的，不是用想的。
- 歷史 turn 不重掛圖：舊圖已經在她自己的回覆裡被描述過，重送等於每一輪重新計費。
- user turn 會多一行「附了 N 張圖片，但你這次看不到內容，別假裝看得到」的註記；vision entry 在送出前把它換成「內容就在下面」。**這行是給瞎的那幾層看的**——沒有它，模型會很開心地編出圖片內容。這行也會進短期記憶，所以她記得剛才有張她沒看到的圖。
- vision 模型死掉/改名 → 該次回覆退回瞎的文字鏈，聲音不變、只是看不到。Ops signal：`[vision] deepseek model=… images=N` 有出現但 `provider failed label=deepseek:…:vision`。

**圖片從哪來**：@ 她的那則訊息的附件；那則沒附件時，取**被回覆訊息**的附件——「@西寶 這張是什麼」去回覆別人的照片是最常見的送圖方式，而那則訊息自己一張圖都沒有。只吃 DeepSeek 支援的四種格式（jpeg/png/gif/webp），其他格式、超過 `VISION_MAX_BYTES` 的直接跳過（`[vision] skip oversized attachment`）。貼圖片**連結**（embed）目前不算。

**成本與時段**：一張圖最多 384 tokens、flash 費率。vision entry **尖峰也留在鏈頭**——`AI_PEAK_PREFER_FALLBACK` 是拿來省文字錢的，而再怎麼降級，瞎的 provider 也回答不了「這張是什麼」。但免費 guild 燒完 `AI_FREE_DAILY_LIMIT` 之後連 vision 也不給（額度就是用來擋 owner key 的花費，而圖是比較貴的那半）。

**timeout 另計**：`VISION_FETCH_TIMEOUT_MS`（10 s）管我們抓 Discord CDN 那段，`VISION_TIMEOUT_MS`（25 s）管送給 DeepSeek 那段——兩段網路加起來本來就不該塞進文字用的 `AI_TIMEOUT_MS`（8 s）。

## Call shape

- All providers use `withAbortTimeout()` for timeout + error handling.
- DeepSeek V4 defaults to thinking mode. `/voice` and daily recaps explicitly use the regular `high` thinking policy with reasoning headroom; voice requests therefore retain the provider's long-tail latency risk.
- DeepSeek + Groq share OpenAI-compatible format: `messages[]`, `Bearer` auth.
- Gemini uses its own REST shape: `contents[]`, `?key=`.
- Each provider call returns a result object: `{ ok: true, text }` on success, `{ ok: false, kind, ... }` on failure (`kind` ∈ `auth` / `rate_limit` / `timeout` / `network` / `server` / `queue_exceeded` / `empty` / `unknown`). Helpers `ok(text)` / `fail(kind, extra)` in [providers.js](../src/ai/providers.js).
- Any per-layer failure triggers the next layer — **bot never goes silent**.

## Circuit breaker

[src/ai/circuit.js](../src/ai/circuit.js) keeps a per-provider-label cooldown so the chain doesn't waste `AI_TIMEOUT_MS` (8 s) re-trying a known-broken provider on every mention.

**State** is `Map<label, { cooldownUntil, lastFailureKind, lastFailureAt, failCount }>`, in-memory, cleared on restart. Same lifetime model as `aiConversationHistory`.

**Cooldown by failure kind** (`getCooldownMs`):

| `kind` | Cooldown | Why |
|---|---|---|
| `auth` | 10 min | 401/403 — key likely revoked or wrong; don't hammer |
| `rate_limit` | `Retry-After` header (parsed by `parseRetryAfterMs`) → fallback 60 s | Honour what the API tells us |
| `timeout` / `network` / `server` | 60 s | Transient; one minute is enough for blip recovery |
| `queue_exceeded` | 30 s | Legacy provider-specific throttle; retained defensively |
| `empty` | 0 s (no cooldown) | Content issue (safety block / empty candidate), not a provider issue — let next call try again |
| anything else | 30 s | Defensive default |

**Where it's wired** — [src/ai/chain.js](../src/ai/chain.js) `runProviderChain`:

1. Before each provider call: `isProviderAvailable(label)`. If cooling, log `[ai] skip cooling-down provider=<label>` and continue to next.
2. After call: `recordProviderSuccess(label)` (clears state) on `{ ok: true }`; `recordProviderFailure(label, failure)` on `{ ok: false }`.

**Observability**:

- `[ai] skip cooling-down provider=<label>` — provider was skipped this call.
- `[ai] provider failed label=<...> kind=<...> cooldownMs=<N>` — cooldown was just set.
- `getCircuitSnapshot()` returns the current state for a future `/ai-status` slash command (not built yet).

**`empty` is intentional non-cooldown.** Safety blocks and empty model output are about *what was asked*, not about *the provider being unhealthy*. Cooling on `empty` would punish the next innocent caller and mask provider availability. Asserted by `scripts/smoke-ai-circuit.js` — see [scripts.md](scripts.md).

**單次 `timeout` 只記一次 strike，不冷卻**（2026-09-27）。聊天的逾時幾乎都是「這一則想太久」（flash 在故事／說明題上燒 2000～4000+ reasoning tokens），不是 endpoint 掛了；但 owner flash 的 label 是全 guild 共用，一次逾時冷卻 60 s = 下一分鐘所有伺服器都被送去 fallback。現在同一個 key **連續兩次**逾時（中間沒有成功、相隔 ≤ `TIMEOUT_STRIKE_WINDOW_MS` 5 分鐘）才冷卻 60 s；log 上第一次會是 `kind=timeout cooldownMs=0`。

**等待時的「正在輸入」**：[src/typing.js](../src/typing.js) `withTyping` 在 `generateAIReply` 期間每 8 s 重送一次 `sendTyping`（Discord 的提示一次只撐 ~10 s）。失敗不影響回覆。技能可以回傳 `providerOptions`（mention.js 原樣傳給 `generateAIReply`）：故事拉長 DeepSeek 逾時到 60 s、說明題用 `reasoningEffort: "low"`。

## Observability

Log prefix: `[ai]`.

- Startup: `[ai] chain=<a> → <b> → ... timeout=<ms>`
- Per reply: `[ai] used <provider>:<model> tier=<tier> premium=<bool> len=<chars> history_before=<N> group_ctx=<N> roster=<N> profile=<0|1>` (N = prior turns injected)
- Per call: `x-ratelimit-remaining-{tokens,requests}` from Groq/DeepSeek when provided (`logRateHeaders()`) — live quota drain.
- Chain exhausted: `[ai] chain exhausted (X providers tried), falling back to hardcoded reply` — **the ops signal** to grep for.
- Out-of-character reply: `[ai] meta-leak salvaged|rejected label=<provider> head="..."` — [src/ai/meta-leak.js](../src/ai/meta-leak.js) screens chat + scheduled posts (not the JSON extractors). `salvaged` = a meta preamble (「輸出推理內容的要求我沒辦法照做…」) above a `---` was cut, the in-character part below was sent; `rejected` = the reply was leaked planning / a system-voice dump, counted as `empty` so the next layer answers. Cues only count in the first 160 chars; bare 系統提示/語言模型 are deliberately NOT cues (西寶 denying them in character must pass). New leak vocabulary goes into `META_CUES` — re-run it over `data/ai-turn-log.json` to check for false positives.

- Simplified leak fixed: `[s2t] converted N char(s) label=<provider> chars=<字>` — [src/traditional.js](../src/traditional.js) rewrites leaked 簡體 in chat + scheduled posts (zh-TW guilds only) before the length cap and before memory, so 西寶 never sees her own 简体 next turn. Per character from [src/s2t-map.json](../src/s2t-map.json) (`node scripts/build-s2t-map.js` regenerates it from OpenCC): only chars with one safe 繁體 form; ambiguous ones (发 后 干 台 里) are left alone, emoji/sticker/URL/roster names are skipped. Every model leaks (~3% of replies, 2026-11-09 log), so this is a filter, not a provider choice. Wrong conversions → add the char to `KEEP` in the build script; a frequent ambiguous leak → `PREFER`.

## Short-term conversation memory

`aiConversationHistory: Map<channelId, { turns: Array<{role, content}>, lastActivity }>` holds per-channel rolling history.

- `generateAIReply` reads via `getChannelAIHistory(channelId)` and prepends to the current user turn when building `messages[]` (OpenAI-compat) or `contents[]` (Gemini, via `buildGeminiContents` role mapping `assistant→model`).
- After a successful reply, both sides of the exchange are saved via `recordAITurn(channelId, role, content, maxTurns)` — `maxTurns` comes from the guild's tier config.
- Turns beyond `tierConfig.memoryMaxTurns * 2` entries are evicted from the head.
- Channels inactive beyond `AI_MEMORY_TTL_MS` are dropped by `cleanupAIConversationHistory()`.

### Eviction runs in two places

Avoids silent channels lingering in RAM forever:

1. **Lazy** — on every `getChannelAIHistory()` read.
2. **Periodic** — `setInterval(cleanupAIConversationHistory, AI_MEMORY_SWEEP_INTERVAL_MS)` where sweep = `max(60s, AI_MEMORY_TTL_MS/4)`. The interval is `.unref()`'d so it doesn't block process exit.

No persistence — restart clears everything.

## Long-term memory (evidence pipeline)

Per-user profiles in `data/user-profiles.json` ([user-profile-store.js](../src/user-profile-store.js)), built by [observation-extractor.js](../src/ai/observation-extractor.js). Flow: pending interactions → LLM 萃取 observations → LLM consolidation 成結構化條目. Log prefixes: `[observation-extractor]`, `[consolidate]`, `[backlog-sweep]`, `[alias]`.

**Two intake paths, one Discord messageId each.** `direct` = the user @ed 西寶 and got an AI reply. `passive` = the user's line sat in the last 3 group-context rows when *someone else* triggered 西寶 (`getPersonalMemoryContextEntries` in chain.js). Dedup is **by messageId only, never by text** — repeating the same sentence across messages can itself be a trait; the same message scooped twice is the only certain duplicate. Backlog is capped at `PENDING_MAX_COUNT` (60, oldest dropped).

**Evidence is code-enforced, not LLM-trusted.** Extraction prompts number every pending row and tag it 【直接互動】/【旁聽片段】; the model must return `evidence: [編號]` per observation. `attachEvidence` resolves those to `{messageId, at, source}` records and caps confidence: no resolvable message → ≤0.3, single message → ≤0.4, passive-only evidence → ≤0.5. Same-text observations extracted in later batches merge and pool evidence (union by messageId), so a trait can *earn* stability over time.

**Stability bar** (`isStableObservation`): ≥3 distinct messageIds, or 2 distinct messageIds ≥6 h apart. Consolidation splits observations into 已達證據門檻 (may be stated in the profile) vs 證據不足 (must be ignored or hedged with 或許/有時 — never asserted). Both personas demand neutral behavioural wording and explicitly ban unsupported praise (靈魂人物/精準/擅長…).

**Profile format: structured items, not prose.** A profile is `entry.items = {style, topics, interaction, notes}` (說話風格／常聊話題／互動偏好／注意, max 3/4/3/2). Each item is `{text ≤40字, evidence[], firstAt, lastSeenAt, tentative}`. `entry.profile` is still written — it's the rendered text (one field per line, items joined with `；`), kept for legacy readers and history. `buildUserProfileBlock` injects a nested dot list; `profileTextOf(entry)` is the one accessor for "the profile as text" (chain target enrichment, story ingredients).

**Provenance is code-enforced, like evidence.** The consolidation prompt numbers sources — `I*` = existing items (舊印象), `O*` = observations split into 已達證據門檻 / 證據不足 — and the model must return `{"items":[{"field","text","from":["I2","O5"]}]}`. `resolveConsolidatedItems` drops any item citing no known source, pools evidence from cited sources, and only advances `lastSeenAt` when a cited *observation* backs it — rewording an old item doesn't refresh it. `tentative` (rendered `（或許）`) is set by code when the pooled evidence isn't stable and every cited source was itself tentative; the persona is told not to write 或許 itself. `{"items":[]}` = keep the old profile.

**Full fields cap by priority, uncited observations carry over.** When a field overflows its max, `capByPriority` keeps stable evidence first, then more distinct messages, then most recent `lastSeenAt` — never list position. (Until 2026-10-07 it cut by position; models echo old items before new ones, so a full field of evidence-less legacy items — the 2026-09-27 prose→items conversion — silently ate every new observation, and the profile froze at「0 則佐證，最後確認 09-24」.) `selectConsolidatedItems` reports which observations reached a surviving item; `setProfileItems(…, consumed)` drops those, carries the rest to the next pass (`carried` counter, max `OBSERVATION_MAX_CARRY` = 2, evidence-less ones dropped), and leaves observations appended mid-call untouched. Only *fresh* (uncarried) observations count toward the consolidation trigger. Guild profiles use the same two rules. Log: `[consolidate] … cited=N/M obs`.

**Two tiers: outline + detail pool.** The items above are the *outline* (12 slots, always in the system prompt). Every observation is also upserted into `entry.details` (`appendObservations` → `upsertDetails`; no LLM call): bigram-Jaccard ≥ 0.6 counts as the same trait re-worded and pools evidence, cap `DETAIL_MAX` = 40 by `capByPriority`, stale after 180 days. Profiles from before the pool are seeded on read by `detailsOf` (evidence-backed items + pending observations). Consolidation offers the best `DETAIL_CONSOLIDATION_OFFER` = 12 details not already present as observations as `D*` sources — the outline is distilled from the pool, and citing a detail re-confirms an item (`lastSeenAt` moves, real message evidence). Details reach a reply only through [memory-details.js](../src/ai/memory-details.js), as a user-role turn (it changes per message, so it stays out of the cache-stable system prompt): bigram / ascii-word overlap with the message, minus a stoplist and the person's own pool-common tokens → ≤ 3 details; a recall question (「你記得我什麼」「你對 X 有什麼印象」「我是怎樣的人」) → the newest 15 for the speaker and/or named targets. Group-compare snippets get the top 2 details. `/memory show` lists the pool. Log: `[ai] … details=N`.

**Theseus's ship: decay + history.** An item unconfirmed for `ITEM_STALE_MS` (120 d) is hidden at render time and dropped at the next consolidation — impressions must keep earning their place, first impressions can't anchor forever. New observations win on conflict; evaluative wording (praise *or* put-downs) and 西寶's own reactions are not traits. `profileHistory` keeps the last 5 rendered profiles (pushed only when the text changes) so drift is auditable. `/memory show` lists each item with its 佐證 count and 最後確認 date. 暱稱 is a Discord display name (joke decorations included) — a form of address only, never「自稱」or trait evidence.

**綽號 (aliases) — what other people call someone.** Display names are joke-decorated and often don't contain the name friends actually use (「峰哥」 for 「峰【…】」). [alias-extractor.js](../src/ai/alias-extractor.js) has two feeds: the group-context rows a reply already fetched (no extra Discord call; rows carry raw `content` + `replyToUserId`), and — since 2026-10-07 — **every human message** in a guild 西寶 already keeps profiles for (`recordPassiveMessage` from index.js; `ALIAS_PASSIVE_ENABLED`). The reply-only feed saw ~15 lines per @mention and ran 11 batches in the bot's lifetime, so nicknames people use all day never reached it. Rows are buffered **per channel** in memory (≤80, dedup by messageId; never written to disk — it's raw chat of people who may never have talked to 西寶), and every 30 new lines in a channel asks the model for `{person: P#, alias, evidence: [L#]}` over a numbered roster and numbered lines. **The model only proposes; code decides** (`resolveAliasCandidates`): the alias must literally appear in a cited line, the speaker can't be the target, a line that replies to / tags someone *else* doesn't count, and pronouns / kinship terms (姐姐, 哥哥, 學長…) / 西寶's own names / anyone's display name verbatim are rejected — the 2026-09-27 real-chat probe had the model proposing 「姐姐」 (5 messages, would have confirmed) and 「西寶寶」 for humans. Spend is bounded by `ALIAS_EXTRACT_MIN_INTERVAL_MS` (one batch per guild per 20 min) `ALIAS_EXTRACT_DAILY_MAX` (150/day across all guilds, Taipei day, in-memory) and `ALIAS_EXTRACT_GUILD_DAILY_MAX` (6/guild/day); each batch that accepts nothing doubles that guild's interval (cap `ALIAS_EXTRACT_MAX_INTERVAL_MS`, 12 h) until one does. Both feeds run on `MEMORY_PROVIDER_CHAIN` behind the Jev gate (below). Stored on the profile entry as `aliases[{alias, evidence[{messageId, at, speakerId}], lastSeenAt}]`; **confirmed once ≥2 different people have used it** (distinct `speakerId`s — one person saying it twice is usually teasing; the first passive day confirmed 「小色狗」 off a single speaker), ages out after 120 d like items. Confirmed aliases appear in the profile block (`群友常叫他：…`), the familiarity roster (`名字（群友叫：…）`), and imitation name matching (`nameMatchCandidates`); `/memory show` also lists unconfirmed ones.

**Jev gate in front of every extractor.** Aliases, a person's traits (`maybeExtractObservations`, incl. the backlog sweep) and guild topics (`maybeGuildExtract`) first ask a decision model ([decisions.js](../src/ai/decisions.js), `MEMORY_GATE_MODEL` = `typesafe-ai/jev`, ~$0.00002/call, ZDR) one predicate about the same numbered transcript the LLM would get. Below `MEMORY_GATE_THRESHOLD` (0.15) the batch is skipped — cleared exactly like an extraction that found nothing, and an alias skip spends neither daily cap nor empty-streak backoff. Fails open: no key / HTTP error / refusal → `gate=na`, the LLM runs. Every `MEMORY_GATE_AUDIT_EVERY`-th (10) skip of each kind runs anyway as `gate=audit`, so the logs keep showing what skips would have lost. `MEMORY_GATE_MODE`: enforce (default) / shadow (log `would_skip` only) / off. Batches that pass run on `MEMORY_PROVIDER_CHAIN` (Luna → owner DeepSeek flash no-think → free tail), not the reply chain. 2026-11-09 calibration: real traits / topics 0.65–0.98, greetings / one-off requests / links / bot usage 0.02–0.12. Log fields: `gate=… gate_p=… gate_ms=… gate_cost=…`.

**Self-denials outrank group evidence.** When someone tells 西寶 「別叫我X」「我不叫X」「我的綽號不是X」「X不是我的綽號」, [alias-statements.js](../src/ai/alias-statements.js) catches it by regex (clause by clause; captures opening with a verb or ending in 嗎/呢 are rejected so 「別叫我去上班」 isn't a name) at the top of `generateAIReply` — before assembly, so that same reply already sees it. Only the author speaks for themselves. Stored as `aliasDenials[{alias, at, messageId}]` (≤10, **never expire**): the alias is removed from `aliases`, `recordAliasEvidence` refuses it, `confirmedAliases` filters it, and the profile block carries `他親口說過不要這樣叫他（別用）：X`. 「叫我X就好」「可以叫我X」 lifts it. Log: `[alias] statement guild=… deny=…/allow=…`.

**One-shot migration** — [scripts/redistill-profiles.js](../scripts/redistill-profiles.js) converts pre-items prose into items: each old clause becomes an `I*` source (`legacy`, no evidence, `lastSeenAt = profileAt` so it still ages; clauses the old text already hedged with 或許/可能/有時 stay tentative), and the model splits/cites them. Skips already-migrated entries unless `--all`; `--dry-run` to preview old vs new, `--guild <id>` to scope. It must run **while the bot is stopped** (the bot's in-memory store cache clobbers outside writes on its next save) and refuses to start if a `src/index.js` process is visible; mind the watchdog cron before stopping the bot.

**Guild memory (群組摘要) — same treatment, smaller.** [guild-profile-store.js](../src/guild-profile-store.js) keeps `entry.items = {topics, style, memes}` (常聊話題／互動風格／群內梗, max 4/3/3, each ≤30字 — `capGuildItemText` cuts at the last clause break, not mid-word). Intake: every AI reply appends its group-context rows as a snapshot with `lines[{text, messageId, at, speaker}]`, deduped by messageId against what's already pending (overlapping windows used to re-feed the same lines). Extraction numbers the lines `L#` and each observation must cite ≥2 of them; `attachGuildEvidence` caps confidence at 0.3/0.4 for 0/1 resolved messages. **Stable = ≥2 distinct messageIds spanning ≥6 h** (`isGuildStableEvidence`) — a single burst never counts, however many lines it has. Consolidation reuses `resolveConsolidatedItems` with `GUILD_ITEM_SCHEMA` (same `I*`/`O*` `from` provenance; uncited items are dropped). Code also drops items about using 西寶/bots/fixers or naming a member (speaker names + confirmed aliases, ≥2 chars) — the model kept writing 「群友常叫西寶查連結」 and nickname trivia. Items unconfirmed for 60 d hide and drop. No profileHistory, no per-item evidence in `/memory guild`. Migration: [scripts/redistill-guild-profiles.js](../scripts/redistill-guild-profiles.js), same flags and same **bot-must-be-stopped** rule as the user one; legacy prose clauses become tentative `I*` sources with `lastSeenAt = profileAt`.

**Backlog sweep** ([profile-sweep.js](../src/ai/profile-sweep.js)). Extraction normally fires only on the user's own next successful AI reply — passively-scooped users would otherwise accumulate forever (the 30-筆 小翔 case, 2026-07-19). A timer (start +5 min, then every `PROFILE_SWEEP_INTERVAL_MS`, default 1 h, `0` disables) drains users whose backlog ≥ `EXTRACT_MIN_COUNT`: max 3 users per pass, skips anyone whose last pending row is <10 min old (mid-conversation), oldest `lastExtractedAt` first. Uses the same per-guild provider chain as live replies.

## Gemini billing trap

If a Google Cloud project has a billing account attached (even $300 free trial), the Gemini API free tier becomes `limit: 0`.

**Workaround**: create a new project **without billing** via AI Studio's "Create API key in new project" flow.

Groq has no equivalent trap — just sign up, create key, use it. DeepSeek is paid up-front, no trap either.

**Currently we use DeepSeek as primary**, so this trap only bites if the whole chain exhausts and someone tries to rely on Gemini alone.
