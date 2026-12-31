const memoryPrefs = require("../memory-preferences");
const { openReadSource } = require("../memory-access");
const { AI_LONG_TERM_MEMORY_ENABLED, DEEPSEEK_PREMIUM_GUILD_IDS } = require("../config");
const { trimDescription } = require("../utils");
const { screenPersonaReply } = require("./meta-leak");
const { enforceTraditional } = require("../traditional");
const { getGuildLanguage } = require("../language-store");
const { t } = require("../system-text");
const { getTierConfig } = require("../tier-config");
const videoContext = require("./video-context");
const { rewriteRecallQuery } = require("./memory/query-rewrite");
const { recordExchange } = require("./memory");
const { appendPendingInteraction } = require("../user-profile-store");
const { applyAliasStatements } = require("./alias-statements");
const { maybeExtractObservations, maybeGuildExtract } = require("./observation-extractor");
const { recordAliasContext, maybeExtractAliases } = require("./alias-extractor");
const { appendPendingContext } = require("../guild-profile-store");
const { resolveCustomEmojis } = require("./emoji-resolver");
const { extractReactions } = require("./reaction-resolver");
const { loadImageCandidates } = require("./vision");
const { findImageSource } = require("./chat/image-source");
const { isGuildKeyUsable, consumeGuildKeyNotice } = require("./guild-key-store");
const {
  FALLBACK_CHAIN,
  buildMemoryProviderChain,
  MEMORY_PROVIDER_CHAIN,
  orderScheduledChainForPeak,
  buildAIProviderChain,
  AI_PROVIDER_CHAIN,
  buildRecapProviderChain,
  RECAP_PROVIDER_CHAIN,
  buildStoryProviderChain,
  STORY_PROVIDER_CHAIN,
} = require("./providers/chain-builder");
const { quotaReply, isQuotaReply, buildVisionEntry, buildGuildChain, withVision } = require("./providers/guild-chain");
const { runProviderChain } = require("./providers/runner");
const { fetchReferencedMessage, readScene, buildReplyContext } = require("./chat/context-builder");

const PERSONAL_CONTEXT_MEMORY_COUNT = 3;

function getPersonalMemoryContextEntries(groupContextLines, count = PERSONAL_CONTEXT_MEMORY_COUNT) {
  if (!Array.isArray(groupContextLines) || count <= 0) return [];
  return groupContextLines.slice(-count);
}

async function generateAIReply(message, userText, options = {}) {
  const {
    personaOverride = null,
    personaSuffix: suffix = "",
    maxReplyChars = null,
    // Floors, not overrides: a skill declares the budget its output format
    // needs (a story cannot fit 入門's 180 tokens), but a tier already granting
    // more keeps its own, larger limit.
    minTokens: tokenFloor = 0,
    minReplyChars: replyFloor = 0,
    // Extra material a skill gathered for THIS call (story ingredients). It is
    // user-authored Discord text, so it goes in as a user turn beside the group
    // context — never into the system prompt.
    extraUserContext = "",
    skillStatus = "",
    recordMemory: shouldRecord = true,
    // The caller owns delivery. Generating a string is not a send receipt.
    onReplyReady = null,
    intentText = userText,
    includeHistory: useHistory = true,
    includeContext: useContext = true,
    includeEmojiPrompt = true,
    resolveEmojis = true,
    // Name→entry map of the stickers 西寶 may post, built by the CALLER
    // (src/stickers.js) because it needs a guild fetch + a disk read. Only the
    // paths that can actually attach a sticker pass one; everything else omits
    // it and she never sees the table, so she never emits [貼圖:…] into a recap.
    stickerCatalog = null,
    // Array the CALLER owns: when given, 西寶 is told she may write [反應:…]
    // and the reactions she asked for are pushed into it (stripped from the
    // returned text). Only the mention path passes one — a recap has no
    // message to react to.
    reactionSink = null,
    allowReactionOnly = false,
    // The caller read the text as a question; if the replied-to message holds a
    // video, 西寶 watches it first.
    videoQuestion = false,
    providerOptions = {},
    timing,
  } = options;
  let personaSuffix = suffix;
  let minTokens = tokenFloor;
  let minReplyChars = replyFloor;
  const version = memoryPrefs.revision(message.guildId);
  const enabled = memoryPrefs.canUseMessage(message);
  const access = enabled && useContext && await openReadSource(message, message.channelId, { useEvent: true });
  const recordMemory = shouldRecord && Boolean(access) && typeof onReplyReady === "function";
  const includeHistory = enabled && useHistory;
  const current = () => version === memoryPrefs.revision(message.guildId);
  const tierConfig = getTierConfig(message.guildId);

  // 「別叫我X」 said to 西寶 is recorded before anything is assembled, so the
  // reply to that very message already stops using X.
  if (AI_LONG_TERM_MEMORY_ENABLED && recordMemory) {
    applyAliasStatements(message.guildId, message.author?.id, message.member?.displayName || message.author?.username, intentText, {
      messageId: message.id,
      at: message.createdTimestamp,
    });
  }
  const sceneData = await readScene(message, intentText, access, tierConfig);
  const { refInfo, referenced } = sceneData;
  const photo = await findImageSource(message, intentText, sceneData);
  const videoSource = videoQuestion && referenced && !photo.own &&
      !photo.candidates.some(image => image.galleryIndex)
    ? await videoContext.findVideoSource(referenced, {
        channelId: message.channelId,
        guildId: message.guildId,
      })
    : null;
  if (!current()) return null;
  if (timing) timing.media = videoSource ? "video" : photo.required || photo.candidates.length ? "image" : "none";
  if (!videoSource && photo.required && !photo.candidates.length) return t("mention.imageMissing");

  const metered = buildGuildChain(
    message.guildId,
    tierConfig,
    /深入分析|詳細推導|逐步推理/.test(intentText) && !providerOptions.deepSeek
      ? { ...providerOptions, deepSeek: { reasoningEffort: "high" }, glm: { reasoningEffort: "high" } }
      : providerOptions,
  );
  if (metered.rateLimited) return quotaReply(metered.limitReason);
  // Downloading and transcribing only starts once the quota let this reply
  // through; the frames then get the same vision entries a photo would.
  const video = videoSource ? await videoContext.loadVideoContext(videoSource) : null;
  const images = video ? video.images : await loadImageCandidates(photo.candidates);
  const needsImage = !video && photo.required;
  const { chain } = withVision(metered, message.guildId, images);
  // A blind provider can still discuss a caption in normal chat, but must
  // never answer a request to inspect an image after the vision layers fail.
  const guildChain = needsImage ? chain.filter(entry => entry.options?.images?.length) : chain;
  if (!current()) return null;
  if (needsImage && !guildChain.length) return t("mention.imageUnavailable");
  if (video) {
    personaSuffix = [personaSuffix, videoContext.VIDEO_ANSWER_RULES].filter(Boolean).join("\n\n");
    minTokens = Math.max(minTokens, 900);
    minReplyChars = Math.max(minReplyChars, 1500);
  }
  if (guildChain.length === 0) return null;
  // videoQuestion is a cheap candidate check (even "？" matches). Only
  // actual media should disqualify a text question from query rewriting.
  const ordinaryChat = !personaOverride && !skillStatus && !suffix && !extraUserContext && !videoSource && !photo.candidates.length;
  let rewrote = false;
  const { turns, persona, userTurn, scope, recalling, personal, learningEntries, rankingSourceIds, emojiMap, roster, stats } =
    await buildReplyContext(message, userText, {
      sceneData, access, tierConfig, includeHistory, intentText, images, video, personaSuffix,
      personaOverride, includeEmojiPrompt, stickerCatalog, reactionSink, allowReactionOnly, extraUserContext, skillStatus,
      rewrite: ordinaryChat && rewriteRecallQuery && ((terms, signal) => {
        rewrote = true;
        return rewriteRecallQuery(terms, signal);
      }),
    });

  if (rewrote && !await access.stillReadable()) return null;
  if (!current()) return null;
  if (timing) {
    timing.recall = recalling;
    timing.rewrote = rewrote;
    timing.modelStart = performance.now();
  }
  const result = await runProviderChain(
    guildChain,
    turns,
    persona,
    Math.max(tierConfig.maxTokens, minTokens),
    {
      screen: screenPersonaReply,
      failures: timing?.failures,
      deadlineMs: providerOptions.deadlineMs,
    },
  );
  if (timing) {
    timing.modelEnd = performance.now();
    timing.provider = result?.provider.label || "none";
  }
  // Recheck private membership and shared recall before returning the reply.
  // Ordinary chat only needs the in-flight consent revision check.
  const recheck = access?.privateThread || (recalling && scope.kind !== "personal");
  if (result && recheck && !await access.stillReadable()) return null;
  if (!current()) return null;
  if (result) {
    // Before the cap and before memory, so the next turn never sees (and
    // copies) a Simplified character from 西寶's own previous reply.
    const replyText = enforceTraditional(result.text, {
      language: getGuildLanguage(message.guildId),
      protect: [
        ...roster.map((r) => r.name),
        message.member?.displayName,
        message.author?.globalName,
        message.author?.username,
      ],
      label: result.provider.label,
    });
    const maxChars = Math.max(maxReplyChars || tierConfig.maxReplyChars, minReplyChars);
    let notice = "";
    let commit = null;
    if (recordMemory) {
      let committed = false;
      commit = (sentText, messageId) => {
        if (committed || !current() || !memoryPrefs.canUseMessage(message)) return;
        const answer = (notice ? sentText.replace(notice, "") : sentText)
          .replace(/<a?:(\w+):\d+>/g, ":$1:").trim();
        if (!answer || isQuotaReply(answer)) return;
        committed = true;
        const displayName = message.member?.displayName || message.author?.globalName || message.author?.username;
        const sourceIds = new Set(refInfo?.sourceIds);
        for (const id of rankingSourceIds) sourceIds.add(id);
        const imageSourceId = !video && result.provider.options?.images?.length ? photo.id : null;
        if (imageSourceId) {
          for (const id of photo.sourceIds || []) sourceIds.add(id);
        }
        const repliedUser = message.mentions?.repliedUser;
        if (repliedUser?.id && !repliedUser.bot) sourceIds.add(repliedUser.id);
        sourceIds.delete(message.author?.id);
        sourceIds.delete(message.client?.user?.id);
        recordExchange(message.channelId, message.guildId, tierConfig.memoryMaxTurns,
          { content: userTurn, intentText, scope, userId: message.author?.id, displayName, sourceIds: [...sourceIds], createdTimestamp: message.createdTimestamp },
          { content: answer, messageId, imageSourceId, userId: message.client?.user?.id, displayName: message.client?.user?.username || "西寶" },
        );
        if (AI_LONG_TERM_MEMORY_ENABLED) {
          learnFromReply(message, displayName, userText, answer, personal, learningEntries, [...sourceIds]);
        }
      };
    }
    const isPremium = isGuildKeyUsable(message.guildId) || DEEPSEEK_PREMIUM_GUILD_IDS.includes(message.guildId);
    console.log(
      `[ai] used ${result.provider.label} tier=${tierConfig.tier} premium=${isPremium} len=${result.text.length} ${stats}`,
    );

    // Parse control markers before any length cap. Mentions finish formatting
    // after skill post-processing and sticker extraction. Voice keeps its
    // own string budget and never consumes a pending guild notice.
    let outText = replyText;
    if (reactionSink) {
      const { text, reactions } = extractReactions(outText, emojiMap);
      outText = text;
      reactionSink.push(...reactions);
    }
    if (resolveEmojis) outText = resolveCustomEmojis(outText, emojiMap);
    if (typeof onReplyReady === "function") {
      if (consumeGuildKeyNotice(message.guildId)) notice = t("mention.keyRejected");
      onReplyReady(commit, { maxChars, notice });
      return outText;
    }
    return trimDescription(outText, maxChars);
  }

  console.warn(
    `[ai] chain exhausted (${guildChain.length} providers tried), falling back to hardcoded reply`,
  );
  return needsImage ? t("mention.imageUnavailable") : null;
}

function learnFromReply(message, displayName, userText, answer, personal, learningEntries, sourceIds) {
  const guildId = message.guildId;
  const userId = message.author?.id;
  if (guildId && userId && personal) {
    appendPendingInteraction(guildId, userId, displayName, userText, answer, {
      messageId: message.id,
      source: "direct",
      sourceIds,
      at: message.createdTimestamp,
    });
    maybeExtractObservations(guildId, userId, displayName, runMemoryChain).catch(() => {});
  }
  if (guildId && learningEntries.length > 0) {
    const guildName = message.guild?.name;
    appendPendingContext(guildId, guildName, learningEntries);
    maybeGuildExtract(guildId, guildName, runMemoryChain).catch(() => {});

    recordAliasContext(guildId, learningEntries, message.channelId);
    maybeExtractAliases(guildId, message.channelId, runMemoryChain).catch(() => {});

    const personalContextLines = getPersonalMemoryContextEntries(learningEntries);
    for (const entry of personalContextLines) {
      if (entry.userId) {
        appendPendingInteraction(
          guildId, entry.userId, entry.displayName,
          entry.line, "",
          { messageId: entry.messageId, source: "passive", at: entry.at },
        );
      }
    }
  }
}

// Both alias feeds (this reply path and index.js's passive one) share it.
function runMemoryChain(turns, persona, maxTokens) {
  return runProviderChain(MEMORY_PROVIDER_CHAIN, turns, persona, maxTokens);
}

module.exports = {
  AI_PROVIDER_CHAIN,
  MEMORY_PROVIDER_CHAIN,
  buildMemoryProviderChain,
  runMemoryChain,
  RECAP_PROVIDER_CHAIN,
  STORY_PROVIDER_CHAIN,
  FALLBACK_CHAIN,
  PERSONAL_CONTEXT_MEMORY_COUNT,
  buildAIProviderChain,
  buildRecapProviderChain,
  orderScheduledChainForPeak,
  buildStoryProviderChain,
  buildGuildChain,
  buildVisionEntry,
  fetchReferencedMessage,
  getPersonalMemoryContextEntries,
  runProviderChain,
  generateAIReply,
  isQuotaReply,
  quotaReply,
};
