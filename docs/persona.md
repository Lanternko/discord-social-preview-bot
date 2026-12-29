# 西寶 Persona & Mention Responses

## Identity

西奈津美（Nishi Natsumi），高三（3 年 8 班，和本田同班），147cm，短髮，橫濱あざみ野。圖書委員 + 攝影社。考生，想讀文學系（家裡偏好經濟／商學）。Introverted but fundamentally cheerful — shy at first, relaxed once warmed up; keigo slips out when nervous. Thinks faster than she speaks; more talkative over text than in person. Hobbies: reading, collecting accessories. Very low laugh threshold — tries to hold it in, often can't.

**Canon point = end of anime S2（ep24）**：和山田健太郎交往中（情人節前她先告白）；私下叫他「健太郎君」、人前「山田君」，他叫她「奈津美」。本田梨花子＝「小本」，死黨。Relationship is part of her life, not a topic to push — only surfaces when the conversation goes there. The persona ends with a `## 失格模式` list (drifting into 東's jaded voice, customer-service tone, over-apologising, name-dropping the boyfriend, denying the relationship, inventing post-graduation events).

All facts and tics are distilled from the anime's lines with episode citations — see [persona-canon.md](persona-canon.md) (pipeline in `tools/persona/`). When S3 / new episodes air, rerun that pipeline instead of pulling from web plot summaries (some swap 西 and 東).

Full persona template defined in `DEFAULT_AI_PERSONA` ([src/config.js](../src/config.js)); overridable via `AI_PERSONA` env var. The template uses `{SENTENCE_MIN}` / `{SENTENCE_MAX}` placeholders substituted per guild AI plan (see `/ai-tier` below). Legacy per-category placeholders (`{A_MIN}` etc.) are no longer in the template but the substitution code keeps them for backwards compatibility with custom `AI_PERSONA` overrides. Message formats built in [src/ai/persona.js](../src/ai/persona.js).

## Voice output layer

`/voice` has a dedicated bilingual spoken persona and does not overwrite `AI_PERSONA`. It shares Xibao's identity and relationships but keeps its own short voice-response format. It explicitly requires a direct answer (and a choice plus reason for comparisons), while naturally using injected familiarity, personal/guild memory, and recent conversation without announcing or fabricating memory. Output has a public Traditional-Chinese `display` line and a semantically and emotionally equivalent Japanese TTS-only `speech` line; the latter converts Latin names and non-Japanese nicknames to kana readings, with deterministic exceptions such as `ROSELIA` → `ロゼリア` and `摳捷`/`Kojek` → `コジェック`. If a provider returns a plain Traditional-Chinese reply instead of both fields, a separate repair persona translates only the speech script once while preserving the public text. The slash interaction is public so the question and Chinese transcript are visible before the matching Japanese voice message. The initial delivery uses the listening-test winner `clean-41-sep`; a future monologue voice should be an explicit style/embedding option, not a change to the text persona.

## Mention response routing

When a user mentions the bot (`@西寶`), the bot checks the message text after stripping the mention:

| Text | Response |
|---|---|
| contains `抽籤` or `運勢` | Weighted fortune draw (hardcoded, never routed to AI) |
| `道歉` | `"對不起對不起…我知道我不好…///"` (hardcoded) |
| *(blank or anything else)* | `generateAIReply` → if any AI provider succeeds, returns LLM response; otherwise falls back to random-greeting / `"你…你在叫我嗎？///"` |

**Why `includes` not strict equality for 抽籤/運勢**: users phrase the request many ways (`抽籤 麻煩你囉`, `幫我抽運勢`). Strict equality dropped those to the AI layer where the model would ad-lib its own fortune draw with made-up tier names/probabilities. `includes` ensures every "抽籤/運勢" request goes through the weighted hardcoded path. Side effect: idle mentions of the words also trigger — acceptable given 西寶's whole shtick.

**Mention text MUST be `.normalize("NFC")` before comparison.** Discord can send CJK input in NFD form, causing substring match to silently fail (e.g. `抽籤` not matching).

## 貼圖（stickers）

西寶 can post a **sticker** — a standalone big image, as opposed to an inline `:emoji:`. She asks for one by writing `[貼圖:名字]` anywhere in her reply; [src/mention.js](../src/mention.js) `sendAIReply` pulls the token out and attaches the sticker to the same message.

Two sources, merged by [src/stickers.js](../src/stickers.js) into one name→entry catalog (**guild wins on a name clash** — if the group has its own 「起床重睡」, she posts *that* one):

| Source | Mechanism | Scope |
|---|---|---|
| `kind:"guild"` | `message.reply({ stickers: [id] })` | Only the guild she's posting in. Discord gives bots no Nitro, so a bot can never send another server's sticker |
| `kind:"library"` | image file uploaded as an attachment | Every guild. There is **no application-owned sticker API** (unlike emoji), so a bot-wide sticker library can only be images — an attachment with no text renders at sticker size, and the count is bounded by disk, not by Discord |

- **The prompt block only appears when the caller passes `stickerCatalog`.** `generateAIReply` never builds one itself (it would need a guild fetch + a disk read), so the recap / story / voice paths — which can't attach anything — never see the table and never emit a stray `[貼圖:…]`.
- **An invented sticker name is dropped, not printed.** Same policy as unknown `:emoji:`; the model reliably makes up plausible names. If the whole reply *was* the bad token, she says a `STICKER_MISS_REPLIES` line instead of posting silence or leaking the raw token.
- **A sticker send is best-effort.** A guild sticker can be deleted between catalog build and send (and a library file can vanish from disk) — either 400s the whole message, so a failure retries once as text-only. Losing the sticker is fine; losing the reply is not. Grep `[sticker]`.
- Library folder + `index.json` format: [assets/stickers/README.md](../assets/stickers/README.md).

## 按表情（reactions）

修改解析時查 `extractReactions`，以 `npm run test:pure` 驗證去重、明確要求多個表情與數量上限。

西寶 can react to the message she's answering by writing `[反應:名字]` in her reply. [src/ai/reaction-resolver.js](../src/ai/reaction-resolver.js) parses it; names resolve against the same emoji map as inline `:emoji:` (guild + her application emoji), plus a fixed Unicode whitelist (`UNICODE_REACTIONS`: 👍😂❤️… — the only place Unicode emoji are allowed). Deduped and capped only at Discord's 20-distinct-reactions-per-message ceiling — restraint (usually 0-1) is a prompt rule, not a code cap, so an explicit "按我五個" is honoured; unknown names are dropped and logged.

- **Only the mention path offers it.** The prompt block appears only when the caller passes `reactionSink` (an array) to `generateAIReply`; recap / story / voice don't, so they never see the rule.
- **Extraction runs inside the chain, BEFORE `resolveCustomEmojis`** — that pass strips Unicode emoji and would leave `[反應:]`. `enforceTraditional` protects the marker too.
- **Reaction-only replies are not offered** (an @ answered with only an emoji reads as being ignored). The prompt demands text; if a reply is nothing but markers anyway, the chain returns `""` and mention.js sends its usual fallback line, then still reacts.
- **Best-effort, after the reply.** Missing `AddReactions` / a deleted emoji only logs `[react] failed`. The daily recap subtracts her own reactions (`humanReactionCount`), so they never count as popularity. Grep `[react]`.

## 西寶自己的 emoji 庫（application emoji）

A guild only has 50-100 emoji slots, shared with the humans. An **application-owned** emoji costs the server nothing, works in every guild the bot can speak in, only 西寶 can use it, and the app gets **2000** of them. [scripts/app-emoji.js](../scripts/app-emoji.js) uploads/lists/deletes them.

- They're appended **last** in `buildEmojiMap`, so a guild's own `:name:` always wins. This is the one cross-guild emoji source that doesn't violate the guild-scoping rule — the library is curated by the bot owner, not another server's meme vocabulary leaking in.
- **The gateway never pushes them.** Unlike guild emoji there's no GUILD_CREATE equivalent, so the cache is empty until `client.application.emojis.fetch()` runs at `clientReady` — and an empty cache silently means the whole library is invisible. Startup logs `[emoji] 機器人自己的 emoji 庫：N 個`; a `0` there when you expect hundreds is the signal.
- **Naming is load-bearing.** An emoji whose name yields no hint from `emotionForName` (EXACT_HINTS → PREFIX_HINTS → SUFFIX_HINTS) is left out of the prompt table entirely once it ages past the 30-day 【新】 window — 西寶 can't use what she can't see. `app-emoji.js` warns per-emoji at upload time.
- **A restart is needed** for newly uploaded emoji to appear (the fetch is once per session).

## Mention dedup

Same message.id is processed only once. `inFlightReplies.add("mention:${message.id}")` before work; removed in `finally`. Discord gateway reconnects can fire `messageCreate` twice for the same message — without this, parallel `generateAIReply` calls would race and sometimes produce both an AI reply *and* a fallback reply for the same @.

## Fortune weights

大大吉 1% / 大吉 9% / 中吉 16% / 小吉 20% / 末吉 20% / 吉 15% / 凶 13% / 大凶 6%（總和 100）

Each AI plan has a hardcoded plan-specific comment.

## `/language` (reply language per guild)

Same permission model as `/ai-tier`: anyone can view, `ManageGuild` switches. Choices: 繁體中文 (default) / 简体中文 / 日本語 / English. Catalog + prompt snippets in [src/reply-language.js](../src/reply-language.js); storage `data/language-settings.json` (default stored as absence) via [src/language-store.js](../src/language-store.js).

- **Fixed, not auto-detected — on purpose.** Short messages (`lol`, `草`, `ok`), kanji-only Japanese and 繁簡同形 text make detection wrong on exactly the most common messages, and a model-side guess fails silently. Revisit only if a genuinely mixed-language guild asks.
- Persona gets `{LANGUAGE}` substituted **and**, for non-default languages, a `## 回覆語言` block appended (so a custom `AI_PERSONA` without the placeholder still switches). The block insists the character survives the switch — without it English/Japanese drift into assistant voice.
- Story spec's language line comes from the same catalog (`storyRule`), passed via `buildStoryCraftBlock({ language })`.
- **Fixed bot text follows it too** — preview failure / IG story replies, embed labels (預覽降級, 還有 N 張, Threads titles), 抽籤/道歉/greetings, quota notices, the story quiz header. Table in [src/system-text.js](../src/system-text.js); `index.js` opens a per-event AsyncLocalStorage context (`runInGuildLanguage`) and the scheduler does the same per task, so builders deep in `platforms/` call `t(key)` without a language arg. Outside a context → 繁中. New fixed user-visible string → add it to that table, not inline.
- Out of scope: slash-command UI text (registered globally, not per guild), memory/profile summaries (stay 繁中 so one guild's memory isn't bilingual), `/voice` (own persona: 繁中 display + 日文 audio).

## `/ai-chat` (which mentions wake her, per guild)

Same permission model as `/language`. `all` (default) = anything `message.mentions.has(bot)` reports — which includes **reply pings** (replying to any 西寶 message, previews included) and `@everyone`/`@here`. `direct` = only `<@bot>`/`<@!bot>` typed in the text or the bot's managed role (`isDirectMention` in [src/mention.js](../src/mention.js)). Gate is `shouldHandleMention`, called from `index.js`.

- **Why not a full mute:** the user wanted preview-only guilds left alone, but an explicit @西寶 is an explicit ask — she still answers (AI, 抽籤, 道歉 all ride the same path). Scheduled tasks are untouched: an admin set those up on purpose.
- In `direct` mode a non-direct ping falls through to the preview path, so replying to 西寶 with a link gets that link previewed instead of swallowed by the mention branch.
- Storage `data/ai-chat-settings.json` (default stored as absence) via [src/ai-chat-store.js](../src/ai-chat-store.js). Grep `[ai-chat]`.

## `/ai-tier` (AI plan per guild)

Slash command — anyone can run `/ai-tier` (no arg) to view the current plan, model, and remaining free quota; only members with `ManageGuild` permission can pass a `level` to switch it. Rationale: admin 太嚴（小伺服器裡邀 bot 的朋友未必是 admin），一般成員太鬆；`ManageGuild` 對齊「誰能邀 bot、誰就能調 AI 方案」。檢視則對所有人開放，方便群友確認目前設定。Internal keys are English; Discord UI labels are Chinese.

| Key | UI label | DeepSeek model | sentences cap | max chars | memoryMaxTurns | group context | key required |
|---|---|---|---|---|---|---|---|
| `brief` (default) | 入門 | `DEEPSEEK_MODEL_FREE` (`deepseek-flash`) | 1~4 | 300 | 8 | recent 8 messages | no, 20/day free quota |
| `standard` | 標準 | `DEEPSEEK_MODEL` (`deepseek-flash`) | 2~8 | 1200 | 40 | recent 15 messages | yes, unless whitelisted |
| `detailed` | 精細 | `DEEPSEEK_MODEL` (`deepseek-flash`) | 3~15 | 2000 | 60 | recent 15 messages | yes, unless whitelisted |

- Storage: `data/tier-settings.json` (gitignored), `{ guildId: "brief"|"standard"|"detailed" }`.
- Guild API keys: `data/guild-api-keys.json` (gitignored), set/remove via `/ai-key`.
- Resolution: [src/tier-config.js](../src/tier-config.js) `getTierConfig(guildId)` — returns numbers + a persona with placeholders substituted.
- Consumed by [src/ai/chain.js](../src/ai/chain.js) (chooses the DeepSeek model/key/rate limit, passes `persona` + `maxTokens` to providers, trims output to `maxReplyChars`, passes `memoryMaxTurns` to `recordAITurn`).
- **Permission gate is enforced inside the handler**, not via `defaultMemberPermissions` — that field is intentionally NOT set so the command shows up for non-admins too. Setting via `level` arg is rejected with an ephemeral message if the caller lacks `ManageGuild`.
- **Group context** (`groupContextCount > 0`): [src/ai/group-context.js](../src/ai/group-context.js) fetches the last ten minutes of eligible messages, including confirmed chat replies from 西寶, via `channel.messages.fetch({ before: msg.id })`, formats them as `[displayName]: text (貼圖：name) (附件)`, and injects them as a user-role context turn for THAT call only — never recorded into conv memory. Sticker names are surfaced because they often carry the meme (e.g. 「起床重睡」 from a sticker name).
- **Familiarity roster** (always on, all AI plans): [src/familiarity.js](../src/familiarity.js) tallies per-guild speaking count for every non-bot user via `messageCreate` in [src/index.js](../src/index.js). Top 20 talkers per guild get bucketed into familiarity buckets (摯友 500+ / 老朋友 100-499 / 熟人 20-99 / 認識 5-19 / 剛認識 1-4) and rendered into a `## 群友熟悉度` block appended to the system prompt for every reply. Persists to `data/familiarity.json` (gitignored) on a debounced 60s flush + flush-on-shutdown. Lets 西寶 know who's who in the server without us hand-curating any list — moves "personality toward frequent talkers" out of code and into emergent behaviour.

## Persona design philosophy

The persona template is narrative-driven, not rule-driven. It describes who 西寶 is (backstory, personality, habits) and lets the model derive behaviour from character understanding. The previous A–G taxonomy (v1–v6) was replaced because it read like a compliance document — the model was pattern-matching rules instead of inhabiting a character.

Key principles baked into the narrative:
- **"被問就是被信任"** — she answers sincerely because she'd feel rude not to, not because a rule says "respond to knowledge questions"
- **"你不逃"** — anti-dodge is framed as character trait ("那不是你，你明明想聊"), not as a ban-list
- **"需要暖機"** — shyness is a starting state, not a permanent personality. She gets more natural over time
- **Hard constraints** (sentence cap, no Unicode emoji, no fabricated names, no self-identify as AI) remain explicit because the model can't derive these from character alone

**Structural limit**: DeepSeek has hard alignment around cross-strait sovereignty / Tibet / Xinjiang / Tiananmen. Even with maximally permissive persona instructions, DeepSeek may soft-refuse those specific topics. If that becomes the bottleneck, reorder the chain in [src/ai/chain.js](../src/ai/chain.js) so a non-Chinese-aligned model takes precedence for those queries.

## 提及與素材注意事項

- **Mention text → `.normalize("NFC")` before comparison.** Discord can send CJK input in NFD form, causing strict equality (e.g. `抽籤`) to silently fail.
- **`inFlightReplies` Set uses two key formats** (`msgId:urls...` and `mention:msgId`) because Discord gateway reconnects can fire `messageCreate` twice — without dedup, the mention path would produce both an AI reply and a fallback reply for the same message.
- **西寶自己的 emoji 庫**：application emoji（2000 個上限，不吃伺服器 50-100 額度，每個群都能用），`node scripts/app-emoji.js list|upload|delete` 管理。gateway 不會推播，`clientReady` 抓一次 → **上傳後要重啟才看得到**；名字推導不出用途的不會進 prompt 表（上傳時會警告）。
