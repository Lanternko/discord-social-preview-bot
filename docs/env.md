# Environment Variables

## `/voice` voice reply

| Variable | Default | Notes |
|---|---|---|
| `VOICE_ENABLED` | `false` | 啟用才載入日文語音供應商、修稿及 TTS。休眠時指令只回升級提示 |
| `TTS_SERVER_URL` | `http://127.0.0.1:8055` | Shared Arale Irodori `/tts` and `/warmup` (one process, both voices) |
| `TTS_REQUEST_TIMEOUT_MS` | `60000` | Per-request timeout, including a cold model start |
| `TTS_DEFAULT_REF_ID` | `xibao` | Must stay `xibao` on the shared server, or mood lookup would pick Arale's SI |
| `VOICE_MAX_REPLY_CHARS` | `60` | Transcript cap before sending text to TTS |

`scripts/start-voice-tts.sh` no longer starts a second Irodori on 8056. It checks that `8055` already exposes the `xibao` extra embed; if not, it calls Arale's `start_tts_irodori.sh` (bf16, extra embed + seed `1082616115`, no Arale mood tempo). Override the checkpoint with `XIBAO_VOICE_EMBED`. These settings affect only `/voice`; mentions, scheduled posts, and the existing text persona remain text-only.

| Variable | Default | Notes |
|---|---|---|
| `DISCORD_TOKEN` | *(required)* | |
| `FIXER_INSTAGRAM` | `ddinstagram.com` | Instagram fixer host |
| `FIXER_INSTAGRAM_SECONDARY` | `fxstagram.com` | Second Instagram fixer tried if primary unfurls empty |
| `FIXER_TWITTER` | `fxtwitter.com` | |
| `FIXER_TWITTER_SECONDARY` | `vxtwitter.com` | Second X fixer tried when the primary unfurls its "This post is unavailable" stub (fxtwitter does this intermittently on sensitive posts); also the first OG-recovery candidate |
| `FIXER_THREADS` | `fixthreads.seria.moe` | |
| `FIXER_THREADS_SECONDARY` | `fzthreads.com` | Second Threads fixer tried if primary unfurls empty. Was `threadsez.net` — swapped 2026-07 because it went dead (connection refused) and `fzthreads.com` fetches sensitive/walled posts the primary can't |
| `FIXER_REDDIT` | `rxddit.com` | |
| `FIXER_PIXIV` | `phixiv.net` | |
| `FIXER_BLUESKY` | `bskx.app` | |
| `FIXER_BILIBILI` | `vxbilibili.com` | |
| `FIXER_FACEBOOK` | `facebed.com` | |
| `FIXEMBED_BASE_URL` | `https://fixembed.app/embed?url=` | Generic fallback |
| `SUPPRESS_ORIGINAL_EMBEDS` | `true` | Needs Manage Messages permission |
| `REPLY_MODE` | `reply` | `reply` or `send` |
| `THREADS_TEXT_CARD_ENABLED` | `true` | Threads 文字、回覆、引用、圖片與影片貼文使用深色圖卡（PNG，畫進單張照片時為 WebP）。設為 `false` 保留原 embed 和相簿 |
| `THREADS_TEXT_CARD_TIMEOUT_MS` | `5000` | 每張圖卡共用的期限，包含等待名額、下載頭像、瀏覽器啟動、排版與截圖。逾時沿用原預覽。貼文照片另有固定 4 秒期限。單張照片與全景候選會先下載完才開始計圖卡期限，其餘與圖卡同時進行 |
| `THREADS_TEXT_CARD_MAX_CONCURRENT` | `2` | 同時渲染上限。最多再排隊兩倍的數量，額滿直接沿用原預覽 |
| `THREADS_GRAPHQL_ENABLED` | `true` | Threads metadata 走 Meta 自家 GraphQL 的快路徑（見 `src/threads-graphql.js`）。設 `false` 就整條關掉、只用 Playwright probe |
| `THREADS_GRAPHQL_DOC_ID` | `7448594591874178` | GraphQL persisted query id。**Meta 會不定期換掉**，換掉後每次呼叫都回 `The GraphQL document with ID ... was not found.`，會無聲退回 probe（慢、且有 DOM 競態）。log 出現 `[threads-gql] api error` 連續刷就是該更新這個值 |
| `THREADS_GRAPHQL_APP_ID` | `238260118697367` | `X-Ig-App-Id`，Threads web 的固定值 |
| `THREADS_GRAPHQL_LSD` | `hgmSkqDnLNFckqa7t1vJdn` | `X-Fb-Lsd` token。未登入請求不驗這個值，只要求存在且與 body 的 `lsd` 一致 |
| `THREADS_GRAPHQL_TIMEOUT_MS` | `6000` | 單次 GraphQL 請求逾時。超時＝miss，退回 probe |
| `BROWSER_POOL_IDLE_MS` | `60000` | 最後一個任務結束至關閉共用 Chromium 的閒置時間 |
| `BROWSER_POOL_MAX_CONCURRENT` | `4` | 頁面探測與圖卡合計可同時使用的獨立瀏覽器環境數 |
| `THREADS_PROBE_TIMEOUT_MS` | `15000` | 探測取得名額後的期限，含共用池等待、導覽及頁面解析 |
| `THREADS_PROBE_MAX_CONCURRENT` | `3` | 同時執行的頁面探測上限 |
| `THREADS_PROBE_QUEUE_TIMEOUT_MS` | `8000` | 等待探測名額的上限，逾時走原有降級流程 |
| `THREADS_PROBE_NODE`、`THREADS_PROBE_SCRIPT` | 目前 Node、內建解析器 | 自訂執行檔或腳本時保留子程序模式 |
| `THREADS_METADATA_CACHE_TTL_MS` | `600000` | 10 min Threads metadata cache |
| `EMBED_CHECK_DELAY_MS` | `5000` | Wait before checking if URL embed unfurled |
| `MULTI_IMAGE_PREVIEW_COUNT` | `3` | Threads 退回一般 embed 時，多圖 carousel 顯示前 N 張（圖卡相簿固定最多 9 張，不受此值影響）。被截斷時最後一個 embed 的 description 追加 `... 還有 N 張` 提示。clamp 上限 10（Discord 硬上限） |
| `PLAYWRIGHT_GOTO_TIMEOUT_MS` | `8000` | Inside threads-probe |
| `PLAYWRIGHT_META_WAIT_TIMEOUT_MS` | `1500` | Inside threads-probe |
| `PLAYWRIGHT_MEDIA_WAIT_TIMEOUT_MS` | `2500` | 第一次讀不到媒體時，最多再輪詢多久等 `<video>` 掛上。Threads 的 video 元素比 DOMContentLoaded 晚 ~0.3–1.5s，且**不吐 og:video**，DOM 是唯一來源。純圖貼文最多多花這麼久 |
| `NATIVE_EMBED_WAIT_MS` | `4000` | X 純文字／單圖貼文先等 Discord 原生 embed 這麼久（每秒重抓），到齊就不發西寶的預覽。`0` 關閉（一律發） |
| `R18_SPOILER_ENABLED` | `true` | R18 貼文（X `possibly_sensitive`、pixiv `xRestrict`）改用西寶自製卡＋`SPOILER_` 打碼附件。設 `false` 全部走 fixer 連結（圖不打碼） |
| `INSTAGRAM_MAX_IMAGES` | `4` | IG 照片貼文自製相簿最多顯示幾張（上限 10）。被截掉的以「還有 N 張」提示 |
| `PIXIV_MAX_IMAGES` | `4` | 一則 pixiv 作品最多顯示幾頁（上限 10）。被截掉的以「還有 N 張」提示 |
| `TWEET_MAX_IMAGES` | `4` | 一則 X 貼文最多顯示幾張（Twitter 單則上限就是 4），打碼卡與多圖輪播共用。被截掉的以「還有 N 張」提示 |
| `VIDEO_ATTACHMENT_ENABLED` | `true` | 主開關。Threads 影片 / 含影片的多圖貼文會下載 mp4 → 當 Discord 附件上傳（可播放）。設 `false` 全關，一律退回 fixer |
| `VIDEO_ATTACHMENT_GUILD_IDS` | —（空 = 全部） | 逗號分隔白名單。空 = 所有伺服器都能上傳影片（仍受下方上限保護）；填了就只有這些 guild 能用，其餘走 fixer |
| `VIDEO_ATTACHMENT_MAX_BYTES` | `0`（自動） | `0` = 用該伺服器 boost tier 的 Discord 上傳上限（25 / 50 / 100 MiB）。填正整數再往下 clamp，永遠不超過伺服器上限 |
| `VIDEO_ATTACHMENT_MAX_CONCURRENT` | `2` | 全域同時下載上限。滿了時新的影片貼文直接退回 fixer，不排隊、不堆積 |
| `VIDEO_ATTACHMENT_TIMEOUT_MS` | `20000` | 單支影片下載逾時 → 退回 fixer |
| `SOCIAL_VIDEO_ENABLED` | `true` | IG Reel 先用 yt-dlp 下載再上傳 mp4。`false` = 只走 viewer。同時受 `VIDEO_ATTACHMENT_ENABLED` 與白名單控制 |
| `YT_DLP_PATH` | `~/.local/bin/yt-dlp`，沒有就找 PATH | 沒裝也能跑，只是 Reel 全部退回 viewer、影片問答看不到連結影片。另需 `ffmpeg` / `ffprobe` |
| `VIDEO_CACHE_DIR` | 系統暫存目錄下的 `xibao-video-cache` | 影片與影片問答的暫存。只清自己命名的檔案 |
| `VIDEO_CACHE_TTL_MS` | `21600000`（6 小時） | 暫存多久後過期，每小時清一次。改長要同步改[隱私權政策](privacy-policy.md) |
| `VIDEO_CACHE_MAX_BYTES` | `2147483648`（2 GiB） | 暫存總上限，超過先刪最舊的 |

## 巴哈姆特登入（場外 bsn=60076）

場外整板掛「兒少保護警示」，未登入的 probe 只拿得到警示頁。設了帳密就用手機 App 登入 API（`api.gamer.com.tw/mobile_app/user/v3/do_login.php`，vcode 固定 `9487`，復刻 [ermiana](https://github.com/canaria3406/ermiana)）換 `BAHAENUR`/`BAHARUNE` cookie，塞進 probe 的 browser context。**帳號本身要滿 15 歲、完成手機認證、開啟「顯示敏感內容」**，否則登入了照樣被牆（log `[baha-session] still walled while logged in`）。建議開小帳，別用主帳。

| Variable | Default | Notes |
|---|---|---|
| `BAHA_USER_ID` | — | 巴哈帳號。和密碼都有才啟用；沒設 = 維持未登入行為 |
| `BAHA_PASSWORD` | — | 巴哈密碼 |
| `BAHA_SESSION_TTL_MS` | `259200000`（3 天） | session 快取多久後主動重登（in-memory，重啟會重登一次） |
| `BAHA_LOGIN_COOLDOWN_MS` | `600000` | 登入失敗後多久不再嘗試；也是「剛登入過、被牆也不強制重登」的窗口，免得每個場外連結都去撞登入 API |

## AI provider keys

| Variable | Default | Notes |
|---|---|---|
| `DEEPSEEK_API_KEY` | — | Optional. Primary provider (paid, reliable) |
| `DEEPSEEK_MODEL` | `deepseek-flash` | 2026-09-21 起 API 只剩 `deepseek-flash`（V4.1-Flash，吃圖）與 `deepseek-v4-pro`（V4-Pro-0813，純文字）；`deepseek-chat` / `deepseek-v4-flash` 已下架。要換回 pro：`DEEPSEEK_MODEL=deepseek-v4-pro`（會慢 5~10 倍、貴 4 倍，見下方實測） |
| `DEEPSEEK_MODEL_FREE` | `deepseek-flash` | Model used by the 入門 `/ai-tier` plan when the owner DeepSeek key is available |
| `DEEPSEEK_VISION_MODEL` | `deepseek-flash` | 吃圖的 model（原本的 `deepseek-v4-flash-vision-exp` 已下架，這就是 vision 一直 404/掛掉的原因）。v4-pro 不吃圖，所以這格永遠是 flash。每張圖最多 384 tokens |
| `VISION_ENABLED` | `true` | 設 `false` 後 @西寶 附圖只會走純文字鏈（她會說看不到） |
| `VISION_MAX_IMAGES` | `4` | 一次最多送幾張（一整排 Discord 圖片牆 ≈ 4 張，約 1.6k tokens） |
| `VISION_MAX_BYTES` | `8388608` | 單張上限。圖是我們自己下載後轉 base64 送出，太大的圖等於慢下載 + 肥 request |
| `VISION_TOTAL_MAX_BYTES` | `16777216` | 一次呼叫所有圖的總上限（base64 會膨脹 4/3，DeepSeek request body 上限 48 MiB） |
| `VISION_FETCH_TIMEOUT_MS` | `10000` | 我們去 Discord CDN 抓圖的逾時 |
| `VISION_TIMEOUT_MS` | `25000` | vision 呼叫本身的逾時，比文字的 `AI_TIMEOUT_MS` 長 |
| `OPENAI_VISION_ENABLED` | `true` | DeepSeek vision 失敗時由 Luna（`OPENAI_MODEL`）帶圖再看一次；label `openai:<model>:vision`，用 owner 的 `OPENAI_API_KEY`。`false` = 只有 DeepSeek 看得到圖 |
| `VIDEO_QA_ENABLED` | `true` | 回覆影片並 @西寶 提問時，她先看影片再回答。見 [ai-providers.md](ai-providers.md#影片問答) |
| `VIDEO_QA_MAX_SECONDS` | `600` | 超過這個長度就直說太長 |
| `VIDEO_QA_FRAMES` | `8` | 每支影片截幾張圖給 vision（上限 16） |
| `VIDEO_QA_TRANSCRIBE_MODEL` | `whisper-large-v3-turbo` | Groq 語音轉文字模型，用 `GROQ_API_KEY`。沒金鑰就只看畫面，並講明沒聽到 |
| `STORY_FLASH_MODEL` | `deepseek-flash` | 睡前故事鏈的第一層（思考開）。2026-09-26 同素材實測：一篇約 15–25 s、思考 2–4k tokens，品質不輸 v4-pro，成本約 1/4 |
| `STORY_FLASH_TIMEOUT_MS` | `120000` | 上面那層的逾時；失敗就掉到 v4-pro |
| `STORY_DEEPSEEK_MODEL` | `deepseek-v4-pro` | 睡前故事鏈的第二層（思考開）。兩輪盲測（2026-09-25）唯一沒有爛篇的模型，但錢幾乎都花在思考（3–9k tokens 寫 ~200 tokens 的故事）；一篇約 40–60 s |
| `STORY_DEEPSEEK_TIMEOUT_MS` | `240000` | 上面那層的逾時；逾時/空回就掉到 flash no-think，再掉 luna |
| `STORY_DEEPSEEK_REASONING_HEADROOM` | `16000` | 思考預算（flash 與 v4-pro 兩層共用）。實測吃掉 6180 → 空回、9375 → 故事斷在半句（皆 finish_reason=length）；沒用到的不計費。被截斷的故事鏈會視為失敗往下掉 |
| `STORY_MAX_TOKENS` | `1500` | 故事的顯示預算下限。原本直接用 guild tier 的聊天預算，入門 tier 只有 180，故事會被截斷 |
| `STORY_IMAGE_MAX` | `3` | 睡前故事素材裡最多幾張圖先交給 vision 寫成一句描述（每張一次 flash vision 呼叫） |
| `STORY_QUIZ_RATE` | `0.34` | 睡前故事附「閱讀測驗」的機率（0～1）。題目跟故事同一次呼叫產出、另發一則，答案包在 spoiler；格式不合就只發故事。grep `[story-quiz]` |
| `DEEPSEEK_PREMIUM_GUILD_IDS` | — | Comma-separated guild IDs allowed to use 標準 / 精細 with the owner DeepSeek key instead of setting `/ai-key` |
| `AI_PEAK_PREFER_FALLBACK` | `true` | 尖峰時段（UTC 平日 01–04、06–10）把 owner key 的 DeepSeek 移到鏈尾，改由 luna 先跑；設 `false` 則永遠 DeepSeek 優先 |
| `AI_FREE_DAILY_LIMIT` | `20` | Per-guild daily replies for guilds without `/ai-key` or whitelist — counts every reply whichever provider answers; over it → canned reply. Persisted in `data/ai-daily-usage.json`, resets at Taipei midnight |
| `AI_OWNER_DAILY_LIMIT` | `1500` | Fuse on all owner-paid replies (free + whitelisted) per Taipei day; over it every owner-paid guild gets the canned reply. Own-key guilds are never counted |
| `DEEPSEEK_REASONING_HEADROOM` | `2048` | Extra `max_tokens` added on top of the tier budget **for DeepSeek only**. Reasoning models (現在兩個 model 都預設 thinking) burn most of the budget on hidden `reasoning_content`; without headroom the tier's small display budget (brief=180) gets fully consumed → `finish_reason=length` with empty content. Visible length is still capped by `maxReplyChars`. 只有在明確關掉 thinking 時才適合設 0 |
| `KIMI_API_KEY` | — | Optional. Second provider after DeepSeek |
| `KIMI_ENABLED` | `true` | Set `false` to remove Kimi from all provider chains without deleting its key, for example while the account balance is empty |
| `KIMI_MODEL` | `kimi-k2.6` | Kimi model name |
| `GROQ_API_KEY` | — | Optional. Third layer (Groq free tier) |
| `GROQ_MODELS` | `llama-3.3-70b-versatile,llama-3.1-8b-instant` | Comma-separated within-Groq fallback. Legacy `GROQ_MODEL` read as single-item list |
| `GEMINI_API_KEY` | — | Optional. Last-layer fallback. **See [ai-providers.md](ai-providers.md) for billing trap** |
| `GEMINI_MODEL` | `gemini-2.0-flash` | |
| `AI_PROVIDER` | auto (full chain) | Force single provider: `deepseek`, `kimi`, `glm`, `groq`, `gemini`. Empty = full chain; `KIMI_ENABLED=false` still keeps Kimi disabled |
| `OPENAI_REASONING_EFFORT` | —（API 預設） | Luna 的 `reasoning_effort`（`low`/`medium`/`high`）。不設 = API 預設，閒聊約想 50 token、正經問題約 300。`high` 實測多 100～200 token、每則約多 $0.0002；讓解釋更準，但改不了語氣 |
| `GLM_ENABLED` | `false` | `true` = GLM 放在「owner 付費」的 @ 聊天鏈頭（白名單＋入門免費），DeepSeek 退成第一備援；自帶 key 的伺服器不受影響。2026-09-27 盲測 20 題真實對話 GLM 11:3 勝 deepseek-flash |
| `AI_GATEWAY_API_KEY` | — | Vercel AI Gateway key（`vck_…`）；GLM 需要 |
| `GLM_MODEL` | `zai/glm-5.3-flash` | Gateway 上的 model id |
| `GLM_BASE_URL` | `https://ai-gateway.vercel.sh/v1/chat/completions` | OpenAI 相容端點 |
| `GLM_TIMEOUT_MS` | `12000` | 故意比 DeepSeek 短：卡住就交給 DeepSeek，不讓人等 25 秒 |
| `GLM_HEDGE_MS` | `6000` | GLM 這麼久沒回就同時打下一層，先回的贏；`0` 關閉 |
| `GLM_REASONING_EFFORT` | `low` | GLM 獨立推理強度，空字串沿用 API 預設 |
| `GLM_REASONING_HEADROOM` | `512` | GLM 獨立推理額度，可設為 0 |
| `DEEPSEEK_CHAT_REASONING_EFFORT` | `low` | 全方案一般聊天，含白名單與自帶金鑰。直接重試關閉思考 |
| `AI_CHAIN_DEADLINE_MS` | `45000` | 一般模型鏈的總期限，含對沖與備援，長篇故事和每日回顧另計 |
| `AI_TIMEOUT_MS` | `8000` | Per-call API timeout. Reads legacy `GEMINI_TIMEOUT_MS` if unset |
| `DEEPSEEK_CHAT_TIMEOUT_MS` | `40000` | @ 聊天鏈裡 DeepSeek 那幾層的逾時（owner flash/pro、guild key）。flash 慢的那幾則是在想（1500～4750 reasoning tokens、~190 tok/s），`AI_TIMEOUT_MS` 25 s 會在快寫完時砍掉。故事技能再拉到 60 s（`STORY_CHAT_DEEPSEEK_TIMEOUT_MS`，寫在 story.js）；等待期間有「正在輸入」提示 |
| `RECAP_KIMI_TIMEOUT_MS` | `45000` | Daily-recap-only Kimi timeout; interactive replies still use `AI_TIMEOUT_MS` |
| `RECAP_DEEPSEEK_TIMEOUT_MS` | `90000` | Daily-recap-only DeepSeek timeout. Recaps explicitly keep thinking enabled and retain `DEEPSEEK_REASONING_HEADROOM` |
| `RECAP_GEMINI_TIMEOUT_MS` | `45000` | Daily-recap-only Gemini fallback timeout. The recap chain excludes Groq/Llama |
| `AI_PERSONA` | built-in 西寶 persona | System instruction template — override to reshape personality. Placeholders `{SENTENCE_MIN}` / `{SENTENCE_MAX}` are replaced per AI plan |
| `XIBAO_DB_PATH` | `data/xibao.sqlite` | SQLite 檔案路徑，可指定絕對路徑。測試可用 `:memory:`，關閉連線即清空 |
| `AI_MEMORY_QUERY_REWRITE` | `true` | 一般聊天明確回想且本機無命中或低信心時，允許用主機的 DeepSeek Flash 關閉思考改寫本次查詢詞一次。設為 false 可停用，私密搜尋始終只在本機執行 |
| `AI_MEMORY_CONTEXT_CHARS` | `6000` | 直接引文、群聊、短期問答、歷史命中、人物與摘要共用的 UTF-16 字元上限。分配順序見[記憶](memory.md#即時群聊與送出)。 |
| `AI_MEMORY_RECALL_LIMIT` | `3` | 單次最多引用幾組舊問答，仍受方案輪數與字元上限約束 |
| `AI_MEMORY_TTL_MS` | `1800000` | Inactivity before channel memory is evicted (30 min) |
| `AI_TURN_LOG_RETENTION_DAYS` | `90` | Turns in SQLite older than this are pruned (startup + daily). Stated in the privacy policy — change both together |
| `GUILD_DATA_RETENTION_DAYS` | `30` | Days after the bot leaves a guild before that guild's stored data is erased (cancelled if it rejoins). Stated in the privacy policy |
| `AI_LONG_TERM_MEMORY_ENABLED` | `true` | Enables user/guild long-term observation extraction, profile prompt blocks and retained conversation lookup |
| `ALIAS_PASSIVE_ENABLED` | `true` | Learn nicknames from all chat in guilds 西寶 keeps memory for (not just rows around an @mention) |
| `ALIAS_EXTRACT_MIN_INTERVAL_MS` | `1200000` | Min spacing between alias-extraction batches per guild (20 min) |
| `ALIAS_EXTRACT_DAILY_MAX` | `150` | Global alias-extraction calls per Taipei day (in-memory; restart resets) |
| `PROFILE_SWEEP_INTERVAL_MS` | `3600000` | Backlog-sweep cadence for passively-collected pending interactions (1 h). `0` disables the sweep |
| `EMOJI_TRUSTED_GUILD_IDS` | — | Comma-separated guild IDs whose custom emoji may be shared when the current guild is also trusted |
| `APP_EMOJI_ENABLED` | `true` | Include 西寶's own application-owned emoji library (up to 2000, usable in every guild) in her emoji table. Managed with `node scripts/app-emoji.js` |
| `STICKER_REPLY_ENABLED` | `true` | Let 西寶 post stickers (`[貼圖:名字]`). Off = the sticker table never enters the prompt, so she never tries |
| `STICKER_LIBRARY_DIR` | `<repo>/assets/stickers` | Folder of image files 西寶 can post as her own stickers. Absolute by default so a worktree/cwd change can't silently empty it |
| `STICKER_LIBRARY_MAX_BYTES` | `2097152` | Per-file cap for the sticker library (2 MB). Oversized files are skipped at load, not at send |
| `BOT_OWNER_IDS` | — | Comma-separated user IDs with owner privilege: 🗑️ deletes ANY of 西寶's messages in any guild, bypassing the poster / `ManageMessages` checks (works on orphaned previews too) |

**Reply length, memory depth, and DeepSeek model selection are now per-guild AI plan settings** (see [persona.md](persona.md) `/ai-tier` section), not env vars. The legacy `AI_MAX_REPLY_CHARS` / `AI_MEMORY_MAX_TURNS` env vars are no longer read.
