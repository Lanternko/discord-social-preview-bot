# 西寶的對話記憶

## 設定、事件與搜尋

- `/memory off` 在同一筆交易內保存本伺服器的拒絕設定並刪除個人資料。個人歷史、參與的小組問答、本人事件、待整理資料及活躍度一併清除。停用時仍可即時聊天。再次開啟以時間戳排除停用期間的舊訊息。設定在 `memory_preferences`，不隨 `forget-me` 移除，伺服器資料整批清除時一併移除。
- `/memory event text:週六下午兩點車站集合` 只收明確提交的 1～240 字，沿用原頻道的紀錄上限及期限。討論串有自己的頻道 ID。詢問「之前的共同事件有哪些？」可回想；跨頻道請用 `/memory search query:集合 channel:#旅遊 events:true`。不推算成員的交友關係。
- `/memory search` 預設只查本人個人問答，選 events 只查共同事件。指定單一文字或公告頻道時，查詢前和送出前都重新讀取頻道和成員權限，要求本人及 Bot 皆有查看頻道和讀歷史權限。討論串僅限在該串查。失敗時拒絕，結果僅本人可見。故事、排程回顧若跨頻道，只採用全員可讀且無個別拒絕讀取的來源。
- [本機混合搜尋](../src/ai/memory/retrieval.js) 先確認來源頻道、成員、問答範圍、停用及重啟時間與有效期限，只有符合條件的問答和事件 ID 可以參與排序。私密搜尋全程不呼叫生成模型。
- 一般聊天已明確要求回想、存在可用候選，且本機查無結果或信心低時，可由主機的 DeepSeek Flash 關閉思考[改寫查詢詞](../src/ai/memory/query-rewrite.js)。只傳本次查詢詞，不附歷史、名單或搜尋結果。至多一次、三組詞，1.2 秒內未成功就保留本機結果。改寫後重新檢查權限與記憶版本。這筆請求可能產生費用，可設 `AI_MEMORY_QUERY_REWRITE=false` 關閉。
- 私密搜尋只列命中項目，不經生成模型，回傳最多 3 筆、1,800 字元，仍受主機更低上限限制。安裝及測試見[測試說明](scripts.md)。

## SQLite 與刪除範圍

- [資料庫](../src/storage/database.js) 預設位於 `data/xibao.sqlite`，Discord ID 全部以文字儲存。每個人的摘要、細節、歷史版本和拒用綽號放在同一列。待整理互動、被引用者、別名證據及群組待整理片段另存，日常寫入只更新相關列。發言次數逐筆累加。
- [個人刪除](../src/data-erasure.js) 涵蓋本人檔案、直接及旁聽互動、小組與引用來源問答、本人事件、熟悉度、海巡、群組待整理發言、其他人的別名證據及混合來源快照。引用來源可追溯的新互動也會一併移除。舊版群聊片段沒有 ID 時沿用顯示名稱比對。
- 任何 SQLite 步驟失敗，資料與停用偏好一起回滾。最外層提交後才清除受影響頻道的即時歷史、伺服器別名緩衝，並遞增版本，讓進行中的生成或萃取放棄舊結果。整群清除在同一交易刪除所有 SQLite 資料，再處理低頻 JSON 設定及排程。
- 啟動及每日清理過期資料。海巡紀錄保留 90 天供[巡迴榜](routing.md#巡迴榜)統計，開罰只看近 7 天。排程來源快照仍保留 7 天。舊 JSON、舊備份和手動快照不會跟著資料庫刪除，升級後須依[部署流程](deploy.md#離線遷移至-sqlite)處置。

## 即時群聊與送出

[即時視窗](../src/ai/chat/live-context.js)只看同頻道或同一討論串近 10 分鐘的訊息。入門最多 8 則，標準與精細最多 15 則。真人發言可以包含貼圖名與連結摘要。西寶的 AI 回覆必須能在短期問答中對到成功送出的 Discord 訊息 ID。重啟或淘汰後，未能核對來源的 Bot 聊天文字不會重新加入視窗。其他 Bot、系統通知、額度罐頭和純貼圖回覆不算問答。

[巡迴榜](routing.md#巡迴榜)送出成功後，西寶會在記憶體中保留訊息 ID 和當時的榜單，最多 10 分鐘。直接回覆榜單或在同頻道接著追問時，西寶能讀到當時的名次與次數。查榜本身不寫入問答紀錄。追問用到榜單時，會把查榜者與上榜者列為來源。重啟、關閉海巡、刪除成員資料或變更伺服器內的記憶偏好後，舊榜單就會失效。

即時視窗裡，原訊息和回覆都可見時會標示 `#3（回覆 #1）`。被權限、記憶設定、時限、去重或字數預算排除的原文不會留下編號。這個標示只供當次模型判斷，不另抓舊訊息，也不加入旁聽資料。

同頻道聊天先用訊息事件附帶的資料核對提問者與西寶的頻道查看、歷史讀取權限，缺資料才向 Discord 查詢。私人討論串另查兩者的成員資格。私人討論串與跨人長期回想在模型回覆後重新查驗權限。原發言者、問答成員及直接引用來源的記憶設定與啟用時間在本機檢查，無須逐人查詢現在的群組資格。引用西寶的回覆會沿用原問答來源。停用後再開啟，停用期間的舊訊息與對應回覆仍會被排除。

[提及處理](../src/mention.js)只移除西寶與其託管角色的標記，保留其他人的安全顯示名。抽籤、道歉、技能和回想判斷略過提及名稱，人物和小組範圍依 Discord ID 判定。生成函式仍回傳字串，呼叫端用 `onReplyReady` 取得寫入函式。成功送出後才記錄實際文字，去掉反應、貼圖標記及金鑰通知，自訂表情還原成 `:name:`。送出失敗不寫入問答或啟動該次背景萃取。

`AI_MEMORY_CONTEXT_CHARS` 先分給直接引文與排程來源，再分給即時群聊。引文最多 500 字且不超過總額一半。回覆西寶時，如果原提問仍在合格的即時群聊中，會一起引用最多 160 字，保留當時的發言人和提問條件。群聊優先保留最新訊息，預算為餘額的 45%（至少預留 256 字，仍受餘額限制）。接著放近期問答、舊資料命中、目標人物與發言者，再放熟悉度、群組摘要、比較和細節。額外故事素材也計入上限。當前提問、基本人格和影片分析另計。

[今日回顧](../src/daily-recap.js)會把產生回顧時的群友總數、訊息總數、前五個頻道合計和前五名個人發言數，存成一筆[排程來源](../src/message-provenance.js)。發言數排除機器人，熱門訊息的反應數另計。即使沒人按表情也會保存這份統計。回覆回顧時先放統計，再依相關性挑選放得下的熱門訊息。統計沿用七天保存期限，刪除任何一位納入計算的群友資料時會一起移除。

[回覆流程](../src/ai/chain.js)分開處理 `liveContextEntries` 與 `learningEntries`。入門不將前文送入群組摘要、別名或旁聽記憶。標準與精細只在原有的一般個人或頻道聊天路徑擷取真人發言。直接互動記錄、獨立的被動別名監聽仍沿用既有規則。

## 對話回想

「我們上次約幾點集合？」「上次那家拉麵店叫什麼？」可直接觸發回想。只說昨天做了什麼，或提議下次去哪裡，不會因此啟動查詢。一般文字問句即使有問號，仍可在本機檢索不足時依設定改寫查詢。回覆影片、有圖片或使用技能時不啟用這項改寫。

[conversationScope](../src/ai/conversation-recall.js) 在發言時判斷範圍，同一筆問答只歸一類。先核對伺服器與頻道，再核對成員 ID。小組優先於整群與頻道用詞。舊資料沒有分組資訊，只供原發言者在原頻道回想。

| 範圍 | 例子 | 可以查到 |
|---|---|---|
| 個人 | 你還記得我上次說的大阪拉麵店嗎 | 本人在此頻道的個人問答，同伺服器另有個人印象 |
| 小組 | @小安 還記得我們上次聊過的露營嗎 | 本人和訊息中明確 @ 的其他成員組成同一名單，順序不拘，單獨問答排除 |
| 頻道 | 這個頻道之前聊過的露營 | 同頻道曾明確說「這個頻道」「本頻道」等的共用問答 |
| 整群 | 整個伺服器常聊什麼 | 既有伺服器摘要，不跨頻道搜尋問答原文 |

這是回想時的檢索界線。頻道裡的回覆仍對頻道成員可見。平常聊天可依方案讀當下頻道前文，既有成員印象及群組摘要仍以伺服器為界。問答查詢不索引任意群聊。[意圖判斷](../src/ai/chat/intent.js)只在明確詢問記憶、指向過去對話或查共同事件時補查歷史。「我上次吃拉麵超好吃」「他之前也遇過」「剛剛說過了」仍是日常聊天。即使提及他人或查無資料，也保留現場與近期問答。

[記錄與刪除](../src/ai/memory.js) 使用 `exchanges`、`exchange_members` 及 `channel_events`，每頻道最多 500 筆發言（每組問答兩筆），預設保存 90 天，查詢先排除過期資料。一般聊天只看短期視窗。開啟長期記憶時，明確回想才檢索保留的問答。超過上限時優先移除最舊的完整問答或事件，保留的發言數可能略少於 500。

[文字搜尋](../src/ai/memory-search.js) 先做 NFKC、繁簡與大小寫正規化，去除回想慣用語，保留最多八個關鍵詞。SQLite v2 在寫入、更新、匯入和刪除時用[觸發器](../src/storage/search.js)同步維護 FTS5 索引。索引詞包含中日文相鄰雙字、英數詞與[概念標籤](../src/ai/memory/concepts.js)。BM25 搭配原文命中、四字以上一處增刪改、否定詞與已確認群內綽號排序，近似結果另行標示。缺少 FTS5 時仍可用 JavaScript 比對，恢復支援後會重建索引。

用 [設定](env.md) 控制長度與引用組數。日誌查 `scope`、`recall_hits`、`memory_chars`。跑 `npm run test:pure` 驗證跨人、跨頻道、錯字、過期、刪除、讀取上限及第 16 筆舊細節。

## 從症狀找入口

| 症狀 | 追查順序 | 驗收 |
|---|---|---|
| 忘記剛才的對話 | [短期記憶](ai-providers.md#short-term-conversation-memory) → [memory.js](../src/ai/memory.js) | 核對頻道、輪數、過期時間 |
| 記錯人或綽號 | [別名](../src/ai/alias-extractor.js) → [人物解析](../src/ai/target-context.js) | 分開核對發言者和被提及者 |
| 長期印象沒有更新 | [背景掃描](../src/ai/profile-sweep.js) → [證據提取](../src/ai/observation-extractor.js) → [儲存](../src/user-profile-store.js) | 同訊息去重，不同訊息可累積證據 |
| 已存入卻沒想起 | [generateAIReply](../src/ai/chain.js) → [detectMemoryRecallIntent、pickDetails](../src/ai/memory-details.js) | 先查過期及摘要排除，再比對相關性與新舊排序 |
| 刪除個人或群組資料 | [指令](../src/commands.js) → [eraseUserData、eraseGuildData](../src/data-erasure.js) | 用隔離資料檢查權限、範圍及其他群組不受影響 |

跑 `npm run test:pure` 和 `npm run test:circuit`。排查時使用合成資料，不把真實聊天寫入測試或交接。重新蒸餾會改寫資料，需先核對[維護與 watchdog](deploy.md)，確認已授權、備份及停止寫入。

## Long-term memory (evidence pipeline)

Per-user profiles in `user_profiles` ([user-profile-store.js](../src/user-profile-store.js)), built by [observation-extractor.js](../src/ai/observation-extractor.js). Flow: pending interactions → LLM 萃取 observations → LLM consolidation 成結構化條目. Log prefixes: `[observation-extractor]`, `[consolidate]`, `[backlog-sweep]`, `[alias]`.

**Two intake paths, one Discord messageId each.** `direct` = the user @ed 西寶 and got an AI reply. `passive` = the user's line sat in the last 3 group-context rows when *someone else* triggered 西寶 (`getPersonalMemoryContextEntries` in chain.js). Dedup is **by messageId only, never by text** — repeating the same sentence across messages can itself be a trait; the same message scooped twice is the only certain duplicate. Backlog is capped at `PENDING_MAX_COUNT` (60, oldest dropped).

**Evidence is code-enforced, not LLM-trusted.** Extraction prompts number every pending row and tag it 【直接互動】/【旁聽片段】; the model must return `evidence: [編號]` per observation. `attachEvidence` resolves those to `{messageId, at, source}` records and caps confidence: no resolvable message → ≤0.3, single message → ≤0.4, passive-only evidence → ≤0.5. Same-text observations extracted in later batches merge and pool evidence (union by messageId), so a trait can *earn* stability over time.

**Stability bar** (`isStableObservation`): ≥3 distinct messageIds, or 2 distinct messageIds ≥6 h apart. Consolidation splits observations into 已達證據門檻 (may be stated in the profile) vs 證據不足 (must be ignored or hedged with 或許/有時 — never asserted). Both personas demand neutral behavioural wording and explicitly ban unsupported praise (靈魂人物/精準/擅長…).

**Profile format: structured items, not prose.** A profile is `entry.items = {style, topics, interaction, notes}` (說話風格／常聊話題／互動偏好／注意, max 3/4/3/2). Each item is `{text ≤40字, evidence[], firstAt, lastSeenAt, tentative}`. `entry.profile` is still written — it's the rendered text (one field per line, items joined with `；`), kept for legacy readers and history. `buildUserProfileBlock` injects a nested dot list; `profileTextOf(entry)` is the one accessor for "the profile as text" (chain target enrichment, story ingredients).

**Provenance is code-enforced, like evidence.** The consolidation prompt numbers sources — `I*` = existing items (舊印象), `O*` = observations split into 已達證據門檻 / 證據不足 — and the model must return `{"items":[{"field","text","from":["I2","O5"]}]}`. `resolveConsolidatedItems` drops any item citing no known source, pools evidence from cited sources, and only advances `lastSeenAt` when a cited *observation* backs it — rewording an old item doesn't refresh it. `tentative` (rendered `（或許）`) is set by code when the pooled evidence isn't stable and every cited source was itself tentative; the persona is told not to write 或許 itself. `{"items":[]}` = keep the old profile.

**Full fields cap by priority, uncited observations carry over.** When a field overflows its max, `capByPriority` keeps stable evidence first, then more distinct messages, then most recent `lastSeenAt` — never list position. (Until 2026-10-07 it cut by position; models echo old items before new ones, so a full field of evidence-less legacy items — the 2026-09-27 prose→items conversion — silently ate every new observation, and the profile froze at「0 則佐證，最後確認 09-24」.) `selectConsolidatedItems` reports which observations reached a surviving item; `setProfileItems(…, consumed)` drops those, carries the rest to the next pass (`carried` counter, max `OBSERVATION_MAX_CARRY` = 2, evidence-less ones dropped), and leaves observations appended mid-call untouched. Only *fresh* (uncarried) observations count toward the consolidation trigger. Guild profiles use the same two rules. Log: `[consolidate] … cited=N/M obs`.

**Two tiers: outline + detail pool.** The items above are the *outline* (12 slots, included after history when the context budget allows). Every observation is also upserted into `entry.details` (`appendObservations` → `upsertDetails`; no LLM call): bigram-Jaccard ≥ 0.6 counts as the same trait re-worded and pools evidence, cap `DETAIL_MAX` = 40 by `capByPriority`, stale after 180 days. Profiles from before the pool are seeded on read by `detailsOf` (evidence-backed items + pending observations). Consolidation offers the best `DETAIL_CONSOLIDATION_OFFER` = 12 details not already present as observations as `D*` sources — the outline is distilled from the pool, and citing a detail re-confirms an item (`lastSeenAt` moves, real message evidence). Details reach a reply only through [memory-details.js](../src/ai/memory-details.js), as a user-role turn (it changes per message, so it stays out of the cache-stable system prompt): bigram / ascii-word overlap with the message, minus a stoplist and the person's own pool-common tokens → ≤ 3 details; a general recall question → up to 15 recent details. A specific question prioritizes topic matches. Group-compare snippets get the top 2 details. `/memory show` lists the pool. Log: `[ai] … details=N`.

**Theseus's ship: decay + history.** An item unconfirmed for `ITEM_STALE_MS` (120 d) is hidden at render time and dropped at the next consolidation — impressions must keep earning their place, first impressions can't anchor forever. New observations win on conflict; evaluative wording (praise *or* put-downs) and 西寶's own reactions are not traits. `profileHistory` keeps the last 5 rendered profiles (pushed only when the text changes) so drift is auditable. `/memory show` lists each item with its 佐證 count and 最後確認 date. 暱稱 is a Discord display name (joke decorations included) — a form of address only, never「自稱」or trait evidence.

**綽號 (aliases) — what other people call someone.** Display names are joke-decorated and often don't contain the name friends actually use (「峰哥」 for 「峰【…】」). [alias-extractor.js](../src/ai/alias-extractor.js) has two feeds: the group-context rows a reply already fetched (no extra Discord call; rows carry raw `content` + `replyToUserId`), and — since 2026-10-07 — **every human message** in a guild 西寶 already keeps profiles for (`recordPassiveMessage` from index.js; `ALIAS_PASSIVE_ENABLED`). The reply-only feed saw ~15 lines per @mention and ran 11 batches in the bot's lifetime, so nicknames people use all day never reached it. Rows are buffered **per channel** in memory (≤80, dedup by messageId; never written to disk — it's raw chat of people who may never have talked to 西寶), and every 30 new lines in a channel asks the model for `{person: P#, alias, evidence: [L#]}` over a numbered roster and numbered lines. **The model only proposes; code decides** (`resolveAliasCandidates`): the alias must literally appear in a cited line, the speaker can't be the target, a line that replies to / tags someone *else* doesn't count, and pronouns / kinship terms (姐姐, 哥哥, 學長…) / 西寶's own names / anyone's display name verbatim are rejected — the 2026-09-27 real-chat probe had the model proposing 「姐姐」 (5 messages, would have confirmed) and 「西寶寶」 for humans. Spend is bounded by `ALIAS_EXTRACT_MIN_INTERVAL_MS` (one batch per guild per 20 min) `ALIAS_EXTRACT_DAILY_MAX` (150/day across all guilds, Taipei day, in-memory) and `ALIAS_EXTRACT_GUILD_DAILY_MAX` (6/guild/day); each batch that accepts nothing doubles that guild's interval (cap `ALIAS_EXTRACT_MAX_INTERVAL_MS`, 12 h) until one does. Both feeds run on `MEMORY_PROVIDER_CHAIN` behind the Jev gate (below). Stored on the profile entry as `aliases[{alias, evidence[{messageId, at, speakerId}], lastSeenAt}]`; **confirmed once ≥2 different people have used it** (distinct `speakerId`s — one person saying it twice is usually teasing; the first passive day confirmed 「小色狗」 off a single speaker), ages out after 120 d like items. Confirmed aliases appear in the profile block (`群友常叫他：…`), the familiarity roster (`名字（群友叫：…）`), and imitation name matching (`nameMatchCandidates`); `/memory show` also lists unconfirmed ones.

**Jev gate in front of every extractor.** Aliases, a person's traits (`maybeExtractObservations`, incl. the backlog sweep) and guild topics (`maybeGuildExtract`) first ask a decision model ([decisions.js](../src/ai/decisions.js), `MEMORY_GATE_MODEL` = `typesafe-ai/jev`, ~$0.00002/call, ZDR) one predicate about the same numbered transcript the LLM would get. Below `MEMORY_GATE_THRESHOLD` (0.15) the batch is skipped — cleared exactly like an extraction that found nothing, and an alias skip spends neither daily cap nor empty-streak backoff. Fails open: no key / HTTP error / refusal → `gate=na`, the LLM runs. Every `MEMORY_GATE_AUDIT_EVERY`-th (10) skip of each kind runs anyway as `gate=audit`, so the logs keep showing what skips would have lost. `MEMORY_GATE_MODE`: enforce (default) / shadow (log `would_skip` only) / off. Batches that pass run on `MEMORY_PROVIDER_CHAIN` (Luna → owner DeepSeek flash no-think → free tail), not the reply chain. 2026-11-09 calibration: real traits / topics 0.65–0.98, greetings / one-off requests / links / bot usage 0.02–0.12. Log fields: `gate=… gate_p=… gate_ms=… gate_cost=…`.

**Self-denials outrank group evidence.** When someone tells 西寶 「別叫我X」「我不叫X」「我的綽號不是X」「X不是我的綽號」, [alias-statements.js](../src/ai/alias-statements.js) catches it by regex (clause by clause; captures opening with a verb or ending in 嗎/呢 are rejected so 「別叫我去上班」 isn't a name) at the top of `generateAIReply` — before assembly, so that same reply already sees it. Only the author speaks for themselves. Stored as `aliasDenials[{alias, at, messageId}]` (≤10, **never expire**): the alias is removed from `aliases`, `recordAliasEvidence` refuses it, `confirmedAliases` filters it, and the profile block carries `他親口說過不要這樣叫他（別用）：X`. 「叫我X就好」「可以叫我X」 lifts it. Log: `[alias] statement guild=… deny=…/allow=…`.

**One-shot migration** — [scripts/redistill-profiles.js](../scripts/redistill-profiles.js) converts pre-items prose into items: each old clause becomes an `I*` source (`legacy`, no evidence, `lastSeenAt = profileAt` so it still ages; clauses the old text already hedged with 或許/可能/有時 stay tentative), and the model splits/cites them. Skips already-migrated entries unless `--all`; `--dry-run` to preview old vs new, `--guild <id>` to scope. It must run **while the bot is stopped** (the bot's in-memory store cache clobbers outside writes on its next save) and refuses to start if a `src/index.js` process is visible; mind the watchdog cron before stopping the bot.

**Guild memory (群組摘要) — same treatment, smaller.** [guild-profile-store.js](../src/guild-profile-store.js) keeps `entry.items = {topics, style, memes}` (常聊話題／互動風格／群內梗, max 4/3/3, each ≤30字 — `capGuildItemText` cuts at the last clause break, not mid-word). Intake: eligible Standard and Detailed replies append their human group-context rows as a snapshot with `lines[{text, messageId, at, speaker}]`, deduped by messageId against what's already pending (overlapping windows used to re-feed the same lines). Extraction numbers the lines `L#` and each observation must cite ≥2 of them; `attachGuildEvidence` caps confidence at 0.3/0.4 for 0/1 resolved messages. **Stable = ≥2 distinct messageIds spanning ≥6 h** (`isGuildStableEvidence`) — a single burst never counts, however many lines it has. Consolidation reuses `resolveConsolidatedItems` with `GUILD_ITEM_SCHEMA` (same `I*`/`O*` `from` provenance; uncited items are dropped). Code also drops items about using 西寶/bots/fixers or naming a member (speaker names + confirmed aliases, ≥2 chars) — the model kept writing 「群友常叫西寶查連結」 and nickname trivia. Items unconfirmed for 60 d hide and drop. No profileHistory, no per-item evidence in `/memory guild`. Migration: [scripts/redistill-guild-profiles.js](../scripts/redistill-guild-profiles.js), same flags and same **bot-must-be-stopped** rule as the user one; legacy prose clauses become tentative `I*` sources with `lastSeenAt = profileAt`.

**Backlog sweep** ([profile-sweep.js](../src/ai/profile-sweep.js)). Extraction normally fires only on the user's own next successful AI reply — passively-scooped users would otherwise accumulate forever (the 30-筆 小翔 case, 2026-07-19). A timer (start +5 min, then every `PROFILE_SWEEP_INTERVAL_MS`, default 1 h, `0` disables) drains users whose backlog ≥ `EXTRACT_MIN_COUNT`: max 3 users per pass, skips anyone whose last pending row is <10 min old (mid-conversation), oldest `lastExtractedAt` first. Uses the same per-guild provider chain as live replies.
