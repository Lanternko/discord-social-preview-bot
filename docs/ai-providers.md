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
3. 一般聊天先以 `DEEPSEEK_CHAT_REASONING_EFFORT`（預設 `low`）呼叫，再由同模型、同金鑰的 `:direct` 關閉思考並把額外預算清零。金鑰被拒就略過該金鑰的重試。這兩層共用一次回覆額度。
   - 沒有附件、貼圖、其他使用者提及或引用的簡短招呼與應答，優先使用同一把金鑰的 `:direct`，失敗時保留原推理層。這類訊息走到 `gpt-5.6-luna` 或 `gpt-6-luna` 時使用 `none` 和零額外預算。計費、尖峰排序、技能與圖片處理不變。
4. 其後依設定接 Kimi、OpenAI、Groq 和 Gemini。尖峰時段的順序調整見下文。

背景別名與觀察萃取用 `MEMORY_PROVIDER_CHAIN`。Luna 固定傳 `none`（`gpt-5-nano` 傳 `minimal`）且額外推理預算為 0，獨立於聊天用的 `OPENAI_REASONING_EFFORT`。後備 DeepSeek 直接停用思考。

### GLM 鏈頭（`GLM_ENABLED`，預設關）

開啟後 `glm:<GLM_MODEL>`（Vercel AI Gateway，走 `callOpenAI` 帶 baseUrl/key 覆寫）排在 **owner 付費**的鏈頭：白名單（標準/精細）與入門免費 guild 變成 `glm → deepseek → deepseek:direct → kimi → fallback`。自帶 `/ai-key` 的 guild 不受影響（他們選的是 DeepSeek）。GLM 是 flat-rate，尖峰降級只移 DeepSeek，GLM 照樣在最前面。module-level 的 `AI_PROVIDER_CHAIN`（早安問候等排程）也以 GLM 開頭；recap / story 鏈不動。

- **為什麼**：2026-09-27 從 `data/ai-turn-log.json` 抽 20 題 prod 真實對話重播（同 persona、同前文），使用者盲投 GLM 11、deepseek-flash 3、平手 4。flash 冒簡體字、把 emoji 語法寫壞；GLM 的缺點是偶爾替西寶捏造親身經歷。
- **`GLM_TIMEOUT_MS` 12 s**（比 DeepSeek 的 40 s 短很多）：盲測裡 GLM 也會 25 s 逾時，卡住時要快點交給 DeepSeek。逾時第一次只記 strike，連兩次才冷卻 60 s。
- `GLM_REASONING_EFFORT` 預設 `low`，`GLM_REASONING_HEADROOM` 預設 512，兩者都可獨立設定。
- `GLM_HEDGE_MS` 預設 6 秒。屆時尚未回答就並行呼叫下一個可用的相鄰層，其中一個答案通過檢查就立刻取消另一個請求。主動取消不記失敗、不冷卻，兩邊都失敗才接續後面的備援。下一層冷卻時略過對沖。設 0 關閉，日誌查 `[ai] hedge`。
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

## 影片問答

回覆一則影片訊息、@西寶 並提問（「他在講什麼」「幫我翻譯」）時，[src/ai/video-context.js](../src/ai/video-context.js) 截 8 張圖交給上面的 vision 層，語音用 Groq Whisper 轉成帶時間的文字，兩者放在同一次呼叫裡。

- **什麼時候會跑**：`isVideoQuestion` 判定是提問、被回覆的訊息（往上最多 5 層）有影片、每日額度還沒用完，三個都成立才下載。單純貼連結或回「笑死」都不會用到模型。
- **影片從哪來**：上傳的影片 → 西寶自己預覽的附件（Threads 只能走這條）→ IG、YouTube、Facebook、Bilibili、X 連結。連結只收 `toSocialVideoSource` 認得的格式。
- **看不到就說看不到**：太長、私人、下載失敗時，把原因交給她照實說。X 和 IG `/p/` 不一定是影片，抓不到就當一般訊息回。
- **用量**：2026-12-27 實測每次約 5.5k 輸入、125 輸出 tokens（DeepSeek flash），約 4–7 秒；同一支再問走暫存，約 2 秒。算一次聊天額度。
- 關掉記憶的成員，他的影片不會被讀取。
- Grep `[video-qa]`。

## Call shape

- 所有供應商透過 `withAbortTimeout()` 合併單層逾時和外部取消訊號。一般模型鏈共用 `AI_CHAIN_DEADLINE_MS`（預設 45 秒），到期停止後續嘗試。此時間從模型鏈啟動計算，未含取得 Discord 素材或影片轉錄。
- 明確要求深入分析、詳細推導或逐步推理，以及聊天故事和啟用後的語音，DeepSeek 使用 `high`。聊天故事單層 60 秒，整鏈 90 秒。排程故事與每日回顧沿用各層的長逾時和推理設定。
- DeepSeek + Groq share OpenAI-compatible format: `messages[]`, `Bearer` auth.
- Gemini uses its own REST shape: `contents[]`, `?key=`.
- Each provider call returns a result object: `{ ok: true, text }` on success, `{ ok: false, kind, ... }` on failure (`kind` ∈ `auth` / `rate_limit` / `timeout` / `network` / `server` / `queue_exceeded` / `empty` / `bad_request` / `aborted` / `unknown`). Helpers `ok(text)` / `fail(kind, extra)` in [providers.js](../src/ai/providers.js).
- 一般失敗在剩餘時間內切到下一層。整鏈取消或到期回傳 `null`。

## 回顧失敗、HTTP 400 與餘額誤報

曾有每日回顧截斷 emoji，留下單獨的 UTF-16 surrogate，導致供應商拒收 JSON，連帶影響其他群組（`f4ebaed`）。先查 [daily-recap.js](../src/daily-recap.js) 的截斷與 [providers.js](../src/ai/providers.js) 的 `toJsonBody`。400 歸為 `bad_request`，不可讓下一個群組跳過健康供應商。只有認證類錯誤才提示檢查金鑰或餘額。以 `npm run test:circuit` 驗證半個 emoji、冷卻和告警。

## Circuit breaker

[src/ai/circuit.js](../src/ai/circuit.js) keeps a per-provider-label cooldown so the chain doesn't waste `AI_TIMEOUT_MS` (8 s) re-trying a known-broken provider on every mention.

**State** is `Map<label, { cooldownUntil, lastFailureKind, lastFailureAt, failCount }>`, in-memory, cleared on restart. Same lifetime model as `aiConversationHistory`.

**Cooldown by failure kind** (`getCooldownMs`):

| `kind` | Cooldown | Why |
|---|---|---|
| `auth` | 10 min | 401/403 — key likely revoked or wrong; don't hammer |
| `rate_limit` | `Retry-After` header (parsed by `parseRetryAfterMs`) → fallback 60 s | Honour what the API tells us |
| `timeout` | 首次 0 s，五分鐘內連續第二次 60 s | 見下方 strike 規則 |
| `network` / `server` | 60 s | Transient; one minute is enough for blip recovery |
| `queue_exceeded` | 30 s | Legacy provider-specific throttle; retained defensively |
| `empty` / `bad_request` | 0 s (no cooldown) | 請求格式錯誤或沒有可用內容，下一次仍可嘗試 |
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
- 從收到 Discord 訊息到送出回覆，每次提及記一行 `[chat-timing]`。記錄路由、媒體、結果、供應商、失敗層數、回想與改寫旗標，以及準備、模型鏈、後處理、送出和全程毫秒數。不記錄本文、搜尋詞與成員 ID。送出文字後的記憶寫入和按表情不計入等待。用 `node scripts/chat-timing.js < bot.log` 在本機依路由、媒體、回想類別及結果統計筆數與全程 P50、P95，並看各階段 P95。各階段的分位數不可直接相加。
- Per reply: `[ai] used <provider>:<model> tier=<tier> premium=<bool> len=<chars> history_before=<N> group_ctx=<N> roster=<N> profile=<0|1>` (N = prior turns injected)
- Per call: `x-ratelimit-remaining-{tokens,requests}` from Groq/DeepSeek when provided (`logRateHeaders()`) — live quota drain.
- Chain exhausted: `[ai] chain exhausted (X providers tried), falling back to hardcoded reply` — **the ops signal** to grep for.
- Out-of-character reply: `[ai] meta-leak salvaged|rejected label=<provider> head="..."` — [src/ai/meta-leak.js](../src/ai/meta-leak.js) screens chat + scheduled posts (not the JSON extractors). `salvaged` = a meta preamble (「輸出推理內容的要求我沒辦法照做…」) above a `---` was cut, the in-character part below was sent; `rejected` = the reply was leaked planning / a system-voice dump, counted as `empty` so the next layer answers. Cues only count in the first 160 chars; bare 系統提示/語言模型 are deliberately NOT cues (西寶 denying them in character must pass). New leak vocabulary goes into `META_CUES` — check it against an authorized offline sample of SQLite exchanges for false positives.

- Simplified leak fixed: `[s2t] converted N char(s) label=<provider> chars=<字>` — [src/traditional.js](../src/traditional.js) rewrites leaked 簡體 in chat + scheduled posts (zh-TW guilds only) before the length cap and before memory, so 西寶 never sees her own 简体 next turn. Per character from [src/s2t-map.json](../src/s2t-map.json) (`node scripts/build-s2t-map.js` regenerates it from OpenCC): only chars with one safe 繁體 form; ambiguous ones (发 后 干 台 里) are left alone, emoji/sticker/URL/roster names are skipped. Every model leaks (~3% of replies, 2026-11-09 log), so this is a filter, not a provider choice. Wrong conversions → add the char to `KEEP` in the build script; a frequent ambiguous leak → `PREFER`.

## Short-term conversation memory

系統前綴由人格、語言、代表範例與固定素材規則組成，接著放近期完整問答。熟悉度、群組摘要、人物檔案、即時群聊、細節、回想與引文都排在歷史之後、當前提問之前。歷史已有的西寶回覆依訊息 ID 從現場去重。直接引文和現場並行取得，多人模仿共用一次最多 100 則的頻道查詢，依作者分組，現場顯示量仍受方案限制。

`aiConversationHistory: Map<channelId, { turns: Array<{role, content}>, lastActivity }>` holds per-channel rolling history.

- `generateAIReply` reads scoped pairs via [getConversationContext](../src/ai/memory.js) and prepends to the current user turn when building `messages[]` (OpenAI-compat) or `contents[]` (Gemini, via `buildGeminiContents` role mapping `assistant→model`).
- After a successful reply, both sides of the exchange are saved via `recordExchange(channelId, guildId, maxTurns, question, answer)` — `maxTurns` comes from the guild's tier config.
- Turns beyond `tierConfig.memoryMaxTurns * 2` entries are evicted from the head.
- Channels inactive beyond `AI_MEMORY_TTL_MS` are dropped by `cleanupAIConversationHistory()`.

### Eviction runs in two places

Avoids silent channels lingering in RAM forever:

1. **Lazy** — on each live history or conversation context read.
2. **Periodic** — `setInterval(cleanupAIConversationHistory, AI_MEMORY_SWEEP_INTERVAL_MS)` where sweep = `max(60s, AI_MEMORY_TTL_MS/4)`. The interval is `.unref()`'d so it doesn't block process exit.

Restart clears the live window. Explicit recall can still retrieve [retained exchanges](memory.md) from the same channel.

## Long-term memory (evidence pipeline)

[長期記憶與證據流程](memory.md) 收錄使用者與群組記憶、別名、細節檢索及遷移限制。

## Gemini billing trap

If a Google Cloud project has a billing account attached (even $300 free trial), the Gemini API free tier becomes `limit: 0`.

**Workaround**: create a new project **without billing** via AI Studio's "Create API key in new project" flow.

Groq has no equivalent trap — just sign up, create key, use it. DeepSeek is paid up-front, no trap either.

**Currently we use DeepSeek as primary**, so this trap only bites if the whole chain exhausts and someone tries to rely on Gemini alone.
