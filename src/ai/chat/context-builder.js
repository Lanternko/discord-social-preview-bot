const memoryPrefs = require("../../memory-preferences");
const {
  AI_PERSONA,
  DEFAULT_AI_PERSONA,
  AI_LONG_TERM_MEMORY_ENABLED,
  AI_MEMORY_CONTEXT_CHARS,
  AI_MEMORY_RECALL_LIMIT,
  EMOJI_TRUSTED_GUILD_IDS,
  APP_EMOJI_ENABLED,
} = require("../../config");
const { trimDescription, sanitizeName } = require("../../utils");
const { findReplyProvenance, buildProvenanceBlock } = require("../../message-provenance");
const { situationHint, TONE_HISTORY_TURNS } = require("../persona/builder");
const { buildUserTurn } = require("../persona");
const { lookupConversation } = require("../memory");
const { conversationScope, inScope } = require("../conversation-recall");
const { stripSender } = require("../memory/concepts");
const { wantsRecall } = require("./intent");
const { createLiveReader, fitLiveContext } = require("./live-context");
const {
  extractEmbedContext,
  fetchGroupContext,
  buildGroupContextBlock,
  buildReplyContextBlock,
} = require("../group-context");
const {
  detectImitationIntent,
  resolveTargets,
  samplesByAuthor,
  buildTargetContextBlock,
} = require("../target-context");
const { getFamiliarityRoster, buildFamiliarityBlock } = require("../../familiarity");
const {
  getUserProfile,
  buildUserProfileBlock,
  listUserProfiles,
  profileTextOf,
  isStableEvidence,
  isItemStale,
  confirmedAliases,
} = require("../../user-profile-store");
const { detectGroupCompareIntent, selectCompareCandidates, buildGroupCompareBlock } = require("../group-compare");
const { pickDetails, buildMemoryDetailsBlock, topDetailsText } = require("../memory-details");
const { getGuildProfile, buildGuildProfileBlock } = require("../../guild-profile-store");
const { buildEmojiMap, buildEmojiPromptBlock } = require("../emoji-resolver");
const { buildStickerPromptBlock } = require("../sticker-resolver");
const { buildReactionPromptBlock } = require("../reaction-resolver");
const { buildImageNote } = require("../vision");

// Prompt rendering needs profiles and alias evidence, never raw extraction queues.
const PROMPT_PROFILE = { includePending: false };

// Decorates familiarity rows with the aliases group members actually use, so
// 西寶 can map 「峰哥」 to a roster name. Skipped when long-term memory is off.
function withConfirmedAliases(guildId, roster) {
  if (!AI_LONG_TERM_MEMORY_ENABLED) return roster;
  return roster.map((r) => {
    const aliases = r.userId ? confirmedAliases(getUserProfile(guildId, r.userId, PROMPT_PROFILE)) : [];
    return aliases.length > 0 ? { ...r, aliases } : r;
  });
}

// Discord reply reference: when the @ is itself a reply to a specific message,
// that message is the explicit referent of "你剛剛說的" / "這張圖". Resolving it is
// crucial for replies to her OWN scheduled posts (daily recap / bedtime story),
// which never enter conv memory and are filtered out of group context.
async function fetchReferencedMessage(message) {
  if (!message?.reference?.messageId) return null;
  if (typeof message.fetchReference !== "function") return null;
  try {
    const ref = await message.fetchReference();
    if (ref?.channelId && ref.channelId !== message.channelId) return null;
    return memoryPrefs.canUseMessage(ref, message.guildId) ? ref : null;
  } catch (err) {
    // Referenced message deleted / unfetchable — skip silently.
    console.log(`[ai] reply reference unresolved: ${err.message}`);
    return null;
  }
}

async function readScene(message, intentText, access, tierConfig) {
  const includeContext = Boolean(access);
  // Resolved once, used twice: the referenced message supplies both the reply
  // context block (further down) and — when the @ itself carries no attachment
  // —— the image 西寶 is being asked about.
  const read = createLiveReader({
    guildId: message.guildId, channelId: message.channelId, botId: message.client?.user?.id,
  });
  const imitationActive = includeContext && detectImitationIntent(intentText);
  let messages;
  const [ref, liveContextEntries] = await Promise.all([
    includeContext ? fetchReferencedMessage(message) : null,
    includeContext && tierConfig.groupContextCount
      ? fetchGroupContext(access.channel, tierConfig.groupContextCount, message.id, message.client?.user?.id, {
          read, onMessages: rows => { messages = rows; }, includeSamples: imitationActive,
        })
      : [],
  ]);
  const refInfo = ref && await read(ref, { direct: true, messages });
  const referenced = refInfo ? ref : null;
  return { liveContextEntries, refInfo, referenced, imitationActive, messages, read };
}

// Only reuse pairs already selected for this channel and this prompt. A new
// reply target or a scope change breaks the thread even inside the time limit.
function toneHistory(pairs, message, scope, now) {
  const referenceId = message.reference?.messageId;
  if (referenceId && referenceId !== pairs.at(-1)?.[1].messageId) return [];
  const recent = [];
  for (const [question, answer] of pairs.slice(-TONE_HISTORY_TURNS).reverse()) {
    if (!answer.messageId || question.userId !== message.author?.id ||
        !inScope(question, scope, message.author?.id) ||
        !(question.at <= now && now - question.at < 5 * 60_000)) break;
    recent.unshift(question.intentText ?? stripSender(question.content));
  }
  return recent;
}

// A member joking with someone else does not establish consent to teasing.
// Use the existing stability threshold on direct evidence from the speaker.
function interactionPreferences(profile, now) {
  const { interaction = [], notes = [] } = profile?.items || {};
  return [...interaction, ...notes]
    .filter(item => item?.text && !item.tentative && !isItemStale(item, now) &&
      isStableEvidence(item.evidence?.filter(e => e.source === "direct")))
    .map(item => item.text);
}

async function buildReplyContext(message, userText, {
  sceneData, access, tierConfig, includeHistory, intentText, images, video, personaSuffix,
  personaOverride, includeEmojiPrompt, stickerCatalog, reactionSink, extraUserContext, skillStatus,
  rewrite, allowReactionOnly = false,
}) {
  const includeContext = Boolean(access);
  const { liveContextEntries, refInfo, referenced, imitationActive, messages } = sceneData;
  const userTurn = buildUserTurn(message, userText);
  const scope = conversationScope(message, intentText);
  const recalling = includeHistory && includeContext && AI_LONG_TERM_MEMORY_ENABLED && wantsRecall(intentText);
  const personal = scope.kind === "personal";
  let remaining = AI_MEMORY_CONTEXT_CHARS;
  const take = (block) => {
    if (!block || block.length > remaining) return "";
    remaining -= block.length;
    return block;
  };

  // Allocate by priority, independently of where each block goes in the
  // prompt. Bound the quote so it leaves room for the scene around it.
  let replyBlock = "";
  if (referenced) {
    const content = refInfo.kind === "chat" ? refInfo.content
      : refInfo.kind === "preview" ? extractEmbedContext(referenced) : referenced.content;
    // Keep the speaker and constraints next to the answer across speakers.
    // Only quote a question already admitted to this channel's live window.
    const parentId = referenced.reference?.messageId;
    const question = refInfo.kind === "chat" && parentId &&
      liveContextEntries.find(e => e.messageId === parentId && e.userId)?.line;
    const render = text => buildReplyContextBlock({
      content: text,
      question: question && trimDescription(question, 160).toWellFormed(),
      authorName: sanitizeName(referenced.member?.displayName || referenced.author?.globalName || referenced.author?.username),
      isSelf: referenced.author?.id === message.client?.user?.id,
    });
    const limit = Math.min(500, Math.floor(remaining / 2)) - render("x").length + 1;
    if (limit > 0 && content) replyBlock = take(render(trimDescription(content, limit).toWellFormed()));
  }

  // The reply chain leads back to one of her scheduled posts → put what that
  // post was written from in front of her, so she argues from the originals
  // instead of from her own summary of them (src/message-provenance.js).
  let provenanceBlock = "";
  if (referenced) {
    const found = await findReplyProvenance(referenced, { channelId: message.channelId, guildId: message.guildId });
    if (found && found.entry.guildId === message.guildId && found.entry.channelId === message.channelId) {
      provenanceBlock = take(buildProvenanceBlock(found.entry, userText, { maxChars: remaining }));
      console.log(`[provenance] reply-chain hit message=${found.messageId} kind=${found.entry.kind} chars=${provenanceBlock.length}`);
    }
  }

  // Opening the brief window must not start passive learning. Also keep
  // explicit recalls and tagged groups out of the existing intake path.
  const learningEntries = tierConfig.learnGroupContext && !recalling && (personal || scope.kind === "channel")
    ? liveContextEntries.filter(entry => entry.userId && !entry.isSelf)
    : [];
  const sceneBudget = Math.min(remaining, Math.max(256, Math.floor(remaining * 0.45)));
  const scene = fitLiveContext(liveContextEntries, sceneBudget, buildGroupContextBlock);
  // Reserve the scene first. When a full exchange fits in history, keep it
  // there even while its response is also visible in Discord.
  remaining -= scene.block.length;
  const historyIds = new Set();
  const historyPairs = [];
  const lookup = {
    guildId: message.guildId, channelId: message.channelId, userId: message.author?.id,
    scope, query: intentText,
    maxTurns: tierConfig.memoryMaxTurns, maxHits: AI_MEMORY_RECALL_LIMIT,
  };
  const recent = includeContext && includeHistory
    ? await lookupConversation({
        ...lookup, liveChat: true, recall: false, historyIds, historyPairs,
        maxChars: Math.floor(remaining * (recalling ? 0.3 : 0.55)),
      })
    : { recent: [], chars: 0 };
  remaining -= recent.chars;
  const history = recent.recent;
  const visible = scene.visible.filter(e => !e.isSelf || !historyIds.has(e.messageId));
  const groupBlock = buildGroupContextBlock(visible);
  const groupContextSize = visible.length;
  remaining += scene.block.length - groupBlock.length;
  const conversation = recalling && scope.kind !== "guild"
    ? await lookupConversation({
        ...lookup, recall: true, recallOnly: true,
        eventsOnly: scope.kind === "channel" && /共同事件|共同行程/.test(intentText),
        maxChars: Math.floor(remaining * 0.65),
      }, rewrite)
    : { block: "", hits: 0, chars: 0 };
  remaining -= conversation.chars;

  // Only stable instructions and session catalogs precede the history.
  let persona = personaOverride || tierConfig.persona;

  const emojiMap = buildEmojiMap(
    message.client,
    message.guildId,
    EMOJI_TRUSTED_GUILD_IDS,
    { includeAppEmojis: APP_EMOJI_ENABLED },
  );
  if (includeEmojiPrompt) persona += buildEmojiPromptBlock(emojiMap);
  if (stickerCatalog) persona += buildStickerPromptBlock(stickerCatalog);
  if (reactionSink) persona += buildReactionPromptBlock(allowReactionOnly);

  // Familiarity roster lists who in this server has spoken how much. Tied to
  // identity (not topic), so it goes in for ALL tiers including brief — the
  // ~300 token cost buys 西寶 the ability to greet 摯友 vs 剛認識 differently
  // without us hand-curating any list.
  const roster = includeContext
    ? withConfirmedAliases(message.guildId, getFamiliarityRoster(message.guildId))
    : [];
  const rosterBlock = roster.length ? buildFamiliarityBlock(roster) : "";

  // Target-aware imitation/mention context: when the request is about a
  // specific person (first-person 我 / @mention / named), surface THAT person's
  // profile and — for an explicit imitation — their real recent messages as
  // verbatim voice samples. Without this the profile block only ever describes
  // the speaker, so imitation degrades to trait-list cosplay (it cosplays the
  // labels instead of matching the voice). The extra samples share the same
  // channel read as the live scene. See target-context.js.
  let targetCtxSize = 0;
  let targetBlock = "";
  let compareBlock = "";
  let compareCtxSize = 0;
  let detailBlock = "";
  let detailCtxSize = 0;
  if (includeContext) {
    const knownProfiles = AI_LONG_TERM_MEMORY_ENABLED && imitationActive
      ? listUserProfiles(message.guildId, PROMPT_PROFILE)
      : [];
    const targets = resolveTargets(
      message,
      intentText,
      liveContextEntries,
      knownProfiles,
      imitationActive,
    );
    if (targets.length > 0) {
      const samplesByUser = samplesByAuthor(
        imitationActive ? messages : null, access.channel, targets.map(t => t.userId), message.client?.user?.id,
      );
      const enriched = targets.map((t) => ({
        ...t,
        profile: AI_LONG_TERM_MEMORY_ENABLED
          ? profileTextOf(getUserProfile(message.guildId, t.userId, PROMPT_PROFILE)) || null
          : null,
      }));
      targetBlock = buildTargetContextBlock(enriched, {
        samplesByUser,
        imitation: imitationActive,
      });
      if (targetBlock) targetCtxSize = targets.length;
    }

    // 「群組裡誰最…／給出排名」: the question is about the whole group, which
    // neither the speaker profile nor target resolution covers. See
    // group-compare.js. People already in the target block are skipped.
    if (AI_LONG_TERM_MEMORY_ENABLED && personal && !recalling && !imitationActive && detectGroupCompareIntent(userText)) {
      const people = selectCompareCandidates({
        roster,
        groupEntries: liveContextEntries,
        profileTextFor: (userId) => {
          const entry = getUserProfile(message.guildId, userId, PROMPT_PROFILE);
          const outline = profileTextOf(entry);
          const extra = topDetailsText(entry, 2, outline);
          return extra ? `${outline}\n細節：${extra}` : outline;
        },
        excludeIds: targets.map((t) => t.userId),
      });
      compareBlock = buildGroupCompareBlock(people);
      if (compareBlock) compareCtxSize = people.length;
    }

    // Second memory tier: details from the speaker's (and any target's)
    // detail pool that this message touches — or all of them when the
    // message asks for an overview. See memory-details.js.
    if (AI_LONG_TERM_MEMORY_ENABLED && !imitationActive && (personal || scope.kind === "group")) {
      const authorId = message.author?.id;
      const people = [];
      const seen = new Set();
      const add = (userId, name, self) => {
        if (!userId || seen.has(userId)) return;
        seen.add(userId);
        const entry = getUserProfile(message.guildId, userId, PROMPT_PROFILE);
        if (!entry) return;
        // On a recall question about someone else, the speaker's own pool
        // stays relevance-only.
        const full = recalling && (!self || targets.every((t) => t.userId === authorId));
        const details = pickDetails(entry, intentText, { recall: full, outlineText: profileTextOf(entry) });
        people.push({ name: name || entry.name, details, recall: full, self });
      };
      for (const t of targets) add(t.userId, t.displayName, t.userId === authorId);
      add(authorId, message.member?.displayName || message.author?.username, true);
      detailBlock = buildMemoryDetailsBlock(people);
      if (detailBlock) detailCtxSize = people.reduce((n, p) => n + p.details.length, 0);
    }
  }

  targetBlock = take(targetBlock);
  const profile = AI_LONG_TERM_MEMORY_ENABLED && includeContext
    ? getUserProfile(message.guildId, message.author?.id, PROMPT_PROFILE) : null;
  const profileBlock = take(buildUserProfileBlock(profile));
  const familiarity = take(rosterBlock);
  const guildBlock = AI_LONG_TERM_MEMORY_ENABLED && includeContext
    ? take(buildGuildProfileBlock(getGuildProfile(message.guildId, PROMPT_PROFILE))) : "";
  if (personaSuffix) persona += `\n\n${personaSuffix}`;
  compareBlock = take(compareBlock);
  detailBlock = take(detailBlock);
  if (!detailBlock) detailCtxSize = 0;
  if (!targetBlock) targetCtxSize = 0;
  if (!compareBlock) compareCtxSize = 0;

  // Changing evidence belongs after the reusable conversation prefix. Keep
  // the quoted message and video closest to the question.
  const material = includeContext ? take(extraUserContext) : "";
  let tone = "";
  if (!personaOverride && AI_PERSONA === DEFAULT_AI_PERSONA && !personaSuffix && !imitationActive) {
    const now = Date.now();
    tone = situationHint(intentText, {
      recent: recalling || images.length || video ? [] : toneHistory(historyPairs, message, scope, now),
      preferences: profileBlock ? interactionPreferences(profile, now) : [],
    });
  }
  const context = [
    tone,
    familiarity, guildBlock, profileBlock, material, skillStatus,
    groupBlock, compareBlock, targetBlock, detailBlock, conversation.block,
    replyBlock, provenanceBlock, video?.block,
  ];
  const turns = [
    ...history,
    ...context.filter(Boolean).map(content => ({ role: "user", content })),
    // Only this call needs the blind-provider warning. Replaying it would
    // tell a follow-up that even a successful vision answer saw nothing.
    { role: "user", content: userTurn + buildImageNote(images.length) },
  ];
  return {
    turns, persona, scope, recalling, personal, learningEntries, emojiMap, roster,
    // Nearby boards can inform a follow-up even without a Discord reply.
    // Track only boards that fit in the final prompt for consent and erasure.
    rankingSourceIds: visible.flatMap(entry => entry.rankingSourceIds || []),
    userTurn: images.length ? userTurn + "\n（當時有附圖，歷史只保留文字。）" : userTurn,
    stats: `history_before=${history.length} scope=${scope.kind} recall_hits=${conversation.hits} memory_chars=${AI_MEMORY_CONTEXT_CHARS - remaining} group_ctx=${groupContextSize} target_ctx=${targetCtxSize} compare_ctx=${compareCtxSize} details=${detailCtxSize} reply_ctx=${replyBlock ? 1 : 0} provenance=${provenanceBlock ? 1 : 0} images=${images.length} video=${video ? 1 : 0} roster=${roster.length} profile=${profileBlock ? 1 : 0} extra_ctx=${material.length}`,
  };
}

module.exports = { fetchReferencedMessage, readScene, buildReplyContext };
