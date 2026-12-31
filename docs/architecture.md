# Architecture

CommonJS modules under `src/`. Entry point is [src/index.js](../src/index.js); everything else is a focused module.

## 按任務追查

- 貼連結 → `extractPreviewLinks` → `buildPreviewPayloads` → `sendPreviews`。混貼防雷與翻譯先查[路由限制](routing.md#防雷與翻譯)。
- Threads 圖卡 → [平台路由](../src/platforms/threads.js) 保留原預覽及結構化資料 → [防雷轉換](../src/spoiler-preview.js) → [外送](../src/discord-io.js) 檢查附件權限並呼叫[圖卡渲染器](../src/threads-card.js)。[翻譯按鈕](../src/translation-preview.js) 編輯原訊息時保留附件。
- 提及西寶 → [解析提及](../src/ai/chat/mentions.js) → `generateAIReply` → `runProviderChain` → [整理回覆](../src/ai/chat/reply-format.js) → Discord 送出成功才寫入問答。[意圖](../src/ai/chat/intent.js)決定是否補查舊對話，[即時視窗](../src/ai/chat/live-context.js)核對訊息來源並裁切近期對話。按表情看[人格](persona.md#按表情reactions)，找人與回想看[記憶](memory.md)，回顧失敗看[供應商](ai-providers.md)。
- 排程由 scheduler 派發。回覆既有故事或回顧時，先查 message-provenance 的來源紀錄。
- 使用者可見的變更同步更新 [help-changelog.md](../src/ai/skills/help-changelog.md)。一次性翻譯評測已[歸檔](archive/translation-evals/)，一般開發不需讀取 JSON，評測方法見[翻譯測試](translation-test.md)。

## 執行時行為

- **儲存** — Node 24 內建 `node:sqlite`，每個程序使用同一個延遲開啟的連線和預備陳述式。資料庫預設為 `data/xibao.sqlite`。Bot 登入前檢查結構版本與遷移狀態，關閉前釋放連線。高頻資料與成員刪除共用同步交易，巢狀呼叫用 savepoint。低頻伺服器設定沿用 JSON。初次升級見[離線遷移](deploy.md#離線遷移至-sqlite)。

- **Guild welcome** — [guild-welcome.js](../src/guild-welcome.js): on `guildCreate` 西寶 posts a fixed self-intro (system channel, else top-most text channel she can post in). Fixed text, not an AI call — must work with the chain dead and must not spend the new guild's quota. Grep `[welcome]`.
- **Presence** — [presence.js](../src/presence.js): 西寶's custom status 「正在陪 N 個伺服器聊天」. Set on ready + `shardReady`, re-applied every 10 min, and debounced (30 s) on `guildCreate`/`guildDelete` to stay under the presence rate limit. Grep `[presence]`.
- **語音** — [voice-reply.js](../src/voice-reply.js) 保留 `/voice`，預設只回升級休眠提示。開啟 `VOICE_ENABLED` 才載入 [voice-provider](../src/voice-provider.js)，生成繁中逐字稿及日文台詞，必要時修稿，再經 [tts-client](../src/tts-client.js) 和 [voice-message](../src/voice-message.js) 送出。語音維持獨立人格，不寫聊天記憶。
- **瀏覽器** — 頁面探測和圖卡共用 [browser-pool](../src/browser-pool.js) 的 Chromium。每次工作新建並關閉獨立的 BrowserContext，圖卡維持離線。瀏覽器斷線後由下一次工作重建，閒置自動關閉。
- **Message provenance** — [message-provenance.js](../src/message-provenance.js): pointer from each scheduled post (daily recap / bedtime story + its chat ingredients / its quiz) to what it was written from, as short snapshots in `provenance` and `provenance_sources` (7-day TTL). The scheduler records it after sending; when an `@西寶` reply chain (up to 3 hops) leads back to such a post, `generateAIReply` injects the sources ranked by overlap with the reply, so she answers from the originals instead of from her own summary. A source that is itself a post with provenance (recap → quiz → story) is followed one hop. Erased with the guild / member (data-erasure.js). Grep `[provenance]`.

- 記憶開關與共同事件 → [memory-commands.js](../src/memory-commands.js)、[memory-preferences.js](../src/memory-preferences.js)。跨頻道檢查見 [memory-access.js](../src/memory-access.js)，本機混合檢索見[召回流程](../src/ai/memory/retrieval.js)。
- **Repost backfill** — [repost-backfill.js](../src/repost-backfill.js)：依請求檔一次性回溯指定頻道七天內的歷史貼文連結並寫入海巡紀錄，沿用頻道權限與 opt-out 檢查。Grep `[repost-history]`。

## 模組索引

路徑相對於 `src/`，顯示名稱省略 .js。新增檔案時更新對應列，以 `node scripts/check-docs.js` 核對。

| 任務 | 模組 |
|---|---|
| 指令 | [註冊](../src/discord/commands/registry.js)、[派發與說明](../src/discord/commands/dispatch.js)、[方案與金鑰](../src/discord/commands/ai-tier.js)、[管理](../src/discord/commands/admin.js)、[排程](../src/discord/commands/schedule.js)、[記憶](../src/discord/commands/memory.js) |
| 聊天與模型鏈 | [上下文](../src/ai/chat/context-builder.js)、[看圖與追問的圖片來源](../src/ai/chat/image-source.js)、[供應商與排程鏈](../src/ai/providers/chain-builder.js)、[伺服器用量與視覺](../src/ai/providers/guild-chain.js)、[執行與對沖](../src/ai/providers/runner.js) |
| 萃取與整理 | [提示](../src/ai/memory/prompts.js)、[證據](../src/ai/memory/evidence.js)、[個人萃取](../src/ai/memory/user-extractor.js)、[個人整理](../src/ai/memory/consolidation.js)、[群體萃取與整理](../src/ai/memory/guild-extractor.js)、[待處理排程](../src/ai/memory/backlog.js) |
| 召回 | [FTS5 索引](../src/storage/search.js)、[概念與斷詞](../src/ai/memory/concepts.js)、[排序](../src/ai/memory/retrieval.js)、[查詢改寫](../src/ai/memory/query-rewrite.js) |
| SQLite | [連線與交易](../src/storage/database.js)、[結構版本](../src/storage/schema.js)、[問答與事件](../src/storage/history.js)、[檔案與待整理資料](../src/storage/profiles.js)、[排程來源](../src/storage/provenance.js) |
| 啟動、設定與指令 | [index](../src/index.js)、[config](../src/config.js)、[commands](../src/commands.js)、[presence](../src/presence.js)、[guild-welcome](../src/guild-welcome.js)、[utils](../src/utils.js)、[typing](../src/typing.js)、[system-text](../src/system-text.js)、[language-store](../src/language-store.js) |
| 網址解析、預覽與防雷 | [url-routing](../src/url-routing.js)、[preview](../src/preview.js)、[spoiler-preview](../src/spoiler-preview.js)、[discord-io](../src/discord-io.js)、[native-embed](../src/native-embed.js)、[embeds](../src/embeds.js)、[viewer-cards](../src/viewer-cards.js)、[og-fallback](../src/og-fallback.js)、[embed-video-check](../src/embed-video-check.js)、[video](../src/video.js)、[social-video](../src/social-video.js)、[image-attachment](../src/image-attachment.js)、[panorama](../src/panorama.js)、[html-text](../src/html-text.js)、[reaction-delete](../src/reaction-delete.js) |
| 海巡警察（重複貼文） | [repost-police](../src/repost-police.js)、[repost-store](../src/repost-store.js)、[repost-ranking](../src/repost-ranking.js)、[repost-backfill](../src/repost-backfill.js) |
| 平台路由 | [platforms/threads](../src/platforms/threads.js)、[threads-card](../src/threads-card.js)、[platforms/twitter](../src/platforms/twitter.js)、[platforms/instagram](../src/platforms/instagram.js)、[platforms/bilibili](../src/platforms/bilibili.js)、[platforms/pinterest](../src/platforms/pinterest.js)、[platforms/pixiv](../src/platforms/pixiv.js)、[platforms/bahamut](../src/platforms/bahamut.js)、[platforms/ptt](../src/platforms/ptt.js) |
| 來源解析與抓取 | [browser-pool](../src/browser-pool.js)、[probe](../src/probe.js)、[threads-probe.cjs](../src/threads-probe.cjs)、[threads-graphql](../src/threads-graphql.js)、[threads-url](../src/threads-url.js)、[instagram-url](../src/instagram-url.js)、[instagram-embed](../src/instagram-embed.js)、[bahamut-fetch](../src/bahamut-fetch.js)、[bahamut-session](../src/bahamut-session.js)、[ptt-fetch](../src/ptt-fetch.js) |
| 翻譯、用語及簡繁 | [translation-preview](../src/translation-preview.js)、[ai/translation](../src/ai/translation.js)、[ai/translation-policy](../src/ai/translation-policy.js)、[ai/translation-glossary.json](../src/ai/translation-glossary.json)、[traditional](../src/traditional.js)、[s2t-map.json](../src/s2t-map.json)、[reply-language](../src/reply-language.js) |
| 提及、人格與按表情 | [mention](../src/mention.js)、[ai/persona](../src/ai/persona.js)、[人格核心](../src/ai/persona/core.js)、[對話範例](../src/ai/persona/examples.js)、[人格組裝](../src/ai/persona/builder.js)、[ai/emoji-resolver](../src/ai/emoji-resolver.js)、[ai/reaction-resolver](../src/ai/reaction-resolver.js)、[ai/sticker-resolver](../src/ai/sticker-resolver.js)、[stickers](../src/stickers.js)、[ai/meta-leak](../src/ai/meta-leak.js)、[name-repair](../src/name-repair.js) |
| 模型調度、用量與方案 | [ai/chain](../src/ai/chain.js)、[ai/providers](../src/ai/providers.js)、[執行與取消](../src/ai/providers/execution.js)、[ai/circuit](../src/ai/circuit.js)、[ai/vision](../src/ai/vision.js)、[ai/video-context](../src/ai/video-context.js)、[ai/decisions](../src/ai/decisions.js)、[ai/peak-hours](../src/ai/peak-hours.js)、[ai/rate-limiter](../src/ai/rate-limiter.js)、[ai/guild-key-store](../src/ai/guild-key-store.js)、[tier-store](../src/tier-store.js)、[tier-config](../src/tier-config.js)、[ai-chat-store](../src/ai-chat-store.js) |
| 短期記憶與群友辨識 | [ai/memory](../src/ai/memory.js)、[ai/conversation-recall](../src/ai/conversation-recall.js)、[ai/memory-search](../src/ai/memory-search.js)、[ai/group-context](../src/ai/group-context.js)、[ai/group-compare](../src/ai/group-compare.js)、[ai/target-context](../src/ai/target-context.js)、[ai/alias-statements](../src/ai/alias-statements.js)、[ai/alias-extractor](../src/ai/alias-extractor.js)、[familiarity](../src/familiarity.js) |
| 長期記憶與資料生命週期 | [ai/memory-details](../src/ai/memory-details.js)、[ai/observation-extractor](../src/ai/observation-extractor.js)、[ai/profile-sweep](../src/ai/profile-sweep.js)、[user-profile-store](../src/user-profile-store.js)、[guild-profile-store](../src/guild-profile-store.js)、[data-erasure](../src/data-erasure.js)、[data-retention](../src/data-retention.js)、[guild-departure-store](../src/guild-departure-store.js) |
| 技能與說明 | [ai/skills/index](../src/ai/skills/index.js)、[ai/skills/help](../src/ai/skills/help.js)、[ai/skills/story](../src/ai/skills/story.js)、[ai/skills/help-knowledge.md](../src/ai/skills/help-knowledge.md)、[ai/skills/help-changelog.md](../src/ai/skills/help-changelog.md) |
| 排程、回顧、故事與原文追溯 | [scheduler](../src/scheduler.js)、[schedule-store](../src/schedule-store.js)、[daily-recap](../src/daily-recap.js)、[bedtime-story](../src/bedtime-story.js)、[ai/story-ingredients](../src/ai/story-ingredients.js)、[story-images](../src/story-images.js)、[story-quiz](../src/story-quiz.js)、[message-provenance](../src/message-provenance.js) |
| 語音 | [voice-provider](../src/voice-provider.js)、[voice-message](../src/voice-message.js)、[voice-reply](../src/voice-reply.js)、[tts-client](../src/tts-client.js) |

## Log prefixes

All scoped — grep one to isolate a subsystem:

`[preview]` · `[threads-meta]` · `[threads-gql]` · `[threads-card]` · `[ai]` · `[chat-timing]` · `[group-context]` · `[probe]` · `[permissions]` · `[mention]` · `[commands]` · `[delete]` · `[sticker]` · `[emoji]` · `[presence]` · `[repost]`

[測試選擇與隔離要求](scripts.md)
