const {
  MessageFlags,
  PermissionsBitField,
  AttachmentBuilder,
  ContainerBuilder,
  EmbedBuilder,
  MediaGalleryBuilder,
  TextDisplayBuilder,
} = require("discord.js");
const {
  SUPPRESS_ORIGINAL_EMBEDS,
  REPLY_MODE,
  EMBED_CHECK_DELAY_MS,
  DEDUPE_WINDOW_MS,
} = require("./config");
const { tryRecoverEmbedFromUrls } = require("./og-fallback");
const {
  matchErrorCard,
  readEmbedValue,
  collectEmbedText,
  embedHasMedia,
  embedHasPostMedia,
  hasMeaningfulText,
} = require("./viewer-cards");
const { spoilerLink } = require("./spoiler-preview");
const { threadsAltText } = require("./platforms/threads");
const { renderThreadsCard, selectPosts, loadPhotos, cardPhoto, shrinkPhoto } = require("./threads-card");
const { fetchVideoAttachment, uploadLimitBytes } = require("./video");
const { findBrokenEmbedVideo } = require("./embed-video-check");
const { fetchSpoilerImageAttachments } = require("./image-attachment");
const { fetchPanoramaAttachment, stitchDownloaded } = require("./panorama");
const { trimDescription } = require("./utils");
const { t } = require("./system-text");

const REQUIRED_CHANNEL_PERMISSIONS = [
  { flag: PermissionsBitField.Flags.ViewChannel, name: "ViewChannel" },
  { flag: PermissionsBitField.Flags.SendMessages, name: "SendMessages" },
  {
    flag: PermissionsBitField.Flags.ReadMessageHistory,
    name: "ReadMessageHistory",
  },
  { flag: PermissionsBitField.Flags.EmbedLinks, name: "EmbedLinks" },
];

const recentReplies = new Map();
const inFlightReplies = new Set();

function buildReplyCacheKey(message, url) {
  return `${message.channelId}:${url}`;
}

function buildMessageProcessingKey(message, urls) {
  return `${message.id}:${urls.join("|")}`;
}

function cleanupRecentReplies() {
  const now = Date.now();
  for (const [key, timestamp] of recentReplies.entries()) {
    if (now - timestamp > DEDUPE_WINDOW_MS) {
      recentReplies.delete(key);
    }
  }
}

function shouldSkipRecentReply(message, urls) {
  cleanupRecentReplies();
  return urls.some((url) => {
    const timestamp = recentReplies.get(buildReplyCacheKey(message, url));
    return Boolean(timestamp);
  });
}

function markRecentReplies(message, urls) {
  const now = Date.now();
  for (const url of urls) {
    recentReplies.set(buildReplyCacheKey(message, url), now);
  }
}

function describeMessageLocation(message) {
  const guildName = message.guild?.name || "DM";
  const channelName =
    "name" in message.channel && message.channel.name
      ? `#${message.channel.name}`
      : message.channelId;
  return `guild="${guildName}" channel="${channelName}"`;
}

function getMissingChannelPermissions(message) {
  if (!message.inGuild()) return [];
  // inGuild() can be true while .guild is null when the bot isn't in
  // the guild's cache (e.g. kicked/restored mid-session). Guard so the
  // caller doesn't blow up reading .members on null.
  if (!message.guild) return ["GuildUnavailable"];
  const me = message.guild.members.me;
  if (!me) return ["BotMemberUnavailable"];
  const permissions = message.channel.permissionsFor(me);
  if (!permissions) return ["PermissionsUnavailable"];
  return REQUIRED_CHANNEL_PERMISSIONS.filter(
    (permission) => !permissions.has(permission.flag),
  ).map((permission) => permission.name);
}

function logMissingChannelPermissions(message, missingPermissions) {
  console.warn(
    `[permissions] missing=${missingPermissions.join(",")} ${describeMessageLocation(message)}`,
  );
}

function inferMissingPermissionsFromError(error) {
  const message = error?.message || "";
  const code = error?.code;
  const missing = [];
  if (code === 160002 || /read message history/i.test(message)) {
    missing.push("ReadMessageHistory");
  }
  if (code === 50013 || /missing permissions/i.test(message)) {
    missing.push("MissingPermissions");
  }
  return [...new Set(missing)];
}

function canSuppressEmbeds(message) {
  if (!SUPPRESS_ORIGINAL_EMBEDS || !message.inGuild?.()) return false;
  const me = message.guild?.members.me;
  if (!me) return false;
  return Boolean(
    message.channel.permissionsFor(me)?.has(
      PermissionsBitField.Flags.ManageMessages,
    ),
  );
}

async function suppressOriginalEmbeds(message) {
  if (!SUPPRESS_ORIGINAL_EMBEDS || !message.inGuild()) return;
  if (!message.guild.members.me) return;
  if (!canSuppressEmbeds(message)) {
    console.warn(
      `[permissions] missing=ManageMessages ${describeMessageLocation(message)} while suppressing embeds`,
    );
    return;
  }
  try {
    await message.suppressEmbeds(true);
  } catch (error) {
    console.warn(
      `[preview] suppress failed ${describeMessageLocation(message)}: ${error.message}`,
    );
  }
}

// Viewer-card judgement lives in ./viewer-cards (shared error vocabulary);
// what stays here is the per-platform policy plus the quality tier the
// fallback chain needs.
//
// `quality` matters: "full" is a preview we are happy to keep, "weak" is a
// card that carries real text but no media (an Instagram post always HAS
// media, so this is a half-failed viewer). A weak card does not stop the
// chain — we keep looking for a full one and only fall back to the weak card
// if nothing better turns up, so detection can be strict without ever
// downgrading what the user already sees.
function classifyThreadsViewerEmbed(embed) {
  const hasMedia = embedHasPostMedia(embed);
  const errorReason = matchErrorCard(embed, { hasMedia });
  if (errorReason)
    return { useful: false, quality: "none", reason: errorReason };

  const { title } = collectEmbedText(embed);
  const meaningfulText = hasMeaningfulText(embed, /^threads?$/i);
  if (/^threads?$/i.test(title) && !meaningfulText) {
    return { useful: false, quality: "none", reason: "generic-card" };
  }
  if (!hasMedia && !meaningfulText) {
    return { useful: false, quality: "none", reason: "no-content" };
  }
  // Threads text posts are a real thing, so a caption-only card is complete.
  return { useful: true, quality: "full", reason: "ok" };
}

const VIDEO_POST_PATH = /^\/(?:reels?|tv)\//i;

function isVideoPostEmbed(embed) {
  const url = readEmbedValue(embed, "url");
  if (typeof url !== "string") return false;
  try {
    return VIDEO_POST_PATH.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

function classifyInstagramViewerEmbed(embed) {
  const hasMedia = embedHasPostMedia(embed);
  const errorReason = matchErrorCard(embed, { hasMedia });
  if (errorReason)
    return { useful: false, quality: "none", reason: errorReason };

  if (hasMedia) {
    // A reel / IGTV card that carries a picture but no video is a viewer that
    // lost the mp4: deinstagram then paints a fake play button onto the cover
    // (reel DdvF1gjTizh, 2026-09-30), which reads as a video and plays nothing.
    // Half an answer — keep it as the floor, keep looking for a playable one.
    if (isVideoPostEmbed(embed) && !readEmbedValue(embed, "video")) {
      return { useful: false, quality: "weak", reason: "video-post-cover-only" };
    }
    return { useful: true, quality: "full", reason: "ok" };
  }
  if (!hasMeaningfulText(embed)) {
    // No cover and nothing but the viewer's own branding: pure failure card.
    return {
      useful: false,
      quality: "none",
      reason: embedHasMedia(embed) ? "viewer-artwork-only" : "empty-card",
    };
  }
  // Caption without a cover: every Instagram post is a photo or a video, so
  // this viewer only half-answered. Keep it as a floor, keep looking.
  return { useful: false, quality: "weak", reason: "no-media" };
}

// fxtwitter / vxtwitter error pages ("This post is unavailable :(", "Failed
// to scan your link!") unfurl as a normal-looking card with no post content.
// fxtwitter also sometimes drops a post's media, leaving just the "Name
// (@handle)" title — useless with no body, and wrong when the post HAS media.
function classifyTwitterViewerEmbed(embed, { requireMedia = false } = {}) {
  const hasMedia = embedHasPostMedia(embed);
  const errorReason = matchErrorCard(embed, { hasMedia });
  if (errorReason)
    return { useful: false, quality: "none", reason: errorReason };

  // fxtwitter sometimes drops a post's media, leaving just the "Name
  // (@handle)" title — wrong when the post HAS media, hence requireMedia.
  if (requireMedia && !hasMedia) {
    return { useful: false, quality: "none", reason: "missing-media" };
  }
  const { description } = collectEmbedText(embed);
  if (!hasMedia && !description) {
    return { useful: false, quality: "none", reason: "no-content" };
  }
  return { useful: true, quality: "full", reason: "ok" };
}

function isUsefulThreadsViewerEmbed(embed) {
  return classifyThreadsViewerEmbed(embed).useful;
}

function isUsefulInstagramViewerEmbed(embed) {
  return classifyInstagramViewerEmbed(embed).useful;
}

function isUsefulTwitterViewerEmbed(embed, options = {}) {
  return classifyTwitterViewerEmbed(embed, options).useful;
}

// Judges a whole message's embeds, returning the best card's verdict so the
// caller can log WHY a preview was rejected — the log line is how a new viewer
// failure wording gets discovered before users report it three times.
function classifyViewerPreview(
  embeds,
  viewerValidation = null,
  { requireMedia = false } = {},
) {
  if (!Array.isArray(embeds) || embeds.length === 0) {
    return { useful: false, quality: "none", reason: "no-embed" };
  }
  let classify;
  if (viewerValidation === "threads") classify = classifyThreadsViewerEmbed;
  else if (viewerValidation === "instagram")
    classify = classifyInstagramViewerEmbed;
  else if (viewerValidation === "twitter")
    classify = (embed) => classifyTwitterViewerEmbed(embed, { requireMedia });
  else return { useful: true, quality: "full", reason: "unvalidated" };

  const verdicts = embeds.map(classify);
  return (
    verdicts.find((verdict) => verdict.useful) ||
    verdicts.find((verdict) => verdict.quality === "weak") ||
    verdicts[0]
  );
}

// classifyViewerPreview plus a check that an advertised video really is one.
// Instagram only: its viewers are the ones seen serving a dead og:video.
async function classifyViewerPreviewChecked(
  embeds,
  viewerValidation,
  options,
  deps = {},
) {
  const verdict = classifyViewerPreview(embeds, viewerValidation, options);
  if (!verdict.useful || viewerValidation !== "instagram") return verdict;
  const broken = await (deps.findBrokenEmbedVideo || findBrokenEmbedVideo)(
    embeds,
  );
  return broken ? { useful: false, quality: "none", reason: broken } : verdict;
}

function isViewerPreviewUseful(
  embeds,
  viewerValidation = null,
  { requireMedia = false } = {},
) {
  return classifyViewerPreview(embeds, viewerValidation, { requireMedia })
    .useful;
}

// A payload may carry `videoAttachment` (a direct mp4 URL). Try to download +
// re-upload it so Discord shows a real playable video the bot controls; on a
// miss (too big / disabled / at capacity / fetch fail) the payload keeps its
// existing behaviour — the carousel for a MIXED post, the fixer chain for a
// video-only post — unless it supplied `videoAttachmentMissContent`, a fixer
// URL to swap in instead: Discord unfurls the fixer's og:video by streaming
// the remote mp4, so a video over the guild's upload cap still gets a native
// player. Returns the message body to send.
// A payload may instead carry `spoilerImages` (sensitive X post): download
// them and upload as SPOILER_ attachments under the bot's own card, so nothing
// explicit renders until a reader opens it. On any miss the payload falls back
// to `spoilerMissContent` — the fixer link in spoiler bars, which makes Discord
// blur its own unfurl.
async function resolveSpoilerImages(base, message, options = {}) {
  const urls = base.spoilerImages;
  const missContent = base.spoilerMissContent;
  const spoilerContent = base.spoilerContent;
  delete base.spoilerImages;
  delete base.spoilerMissContent;
  delete base.spoilerContent;
  if (!Array.isArray(urls) || urls.length === 0) return base;

  const fetchAttachments =
    options.fetchSpoilerImageAttachments || fetchSpoilerImageAttachments;
  const attachments = await fetchAttachments(urls, message.guild);
  if (!attachments) {
    if (typeof missContent === "string" && missContent) {
      console.log(`[spoiler] miss → 打碼連結`);
      base.content = missContent;
      delete base.embeds;
    }
    return base;
  }

  base.files = attachments.map(
    (attachment) =>
      new AttachmentBuilder(attachment.buffer, { name: attachment.name }),
  );
  if (spoilerContent) base.content = spoilerContent;
  return base;
}

// A payload may carry `panoramaImages` (equal-size slices from X / pixiv /
// Threads): stitch them into one wide attachment shown in the lead embed,
// replacing the album that Discord would lay out 2x2. On any miss — including slices whose seams
// don't line up, i.e. not a panorama after all — the gallery goes out as is.
async function resolvePanorama(base, message, options = {}) {
  const urls = base.panoramaImages;
  delete base.panoramaImages;
  const fetchAttachment =
    options.fetchPanoramaAttachment || fetchPanoramaAttachment;
  const attachment = await fetchAttachment(urls, message.guild);
  return attachment ? withPanorama(base, attachment) : base;
}

function withPanorama(base, attachment) {
  base.embeds = [
    EmbedBuilder.from(base.embeds[0]).setImage(
      `attachment://${attachment.name}`,
    ),
  ];
  base.files = [
    new AttachmentBuilder(attachment.buffer, { name: attachment.name }),
  ];
  return base;
}

function isComponentsV2(payload) {
  return (payload.flags & MessageFlags.IsComponentsV2) !== 0;
}

function canAttachCard(message) {
  if (!message.inGuild?.() && !message.guild) return true;
  const me = message.guild?.members?.me;
  return Boolean(me && message.channel?.permissionsFor?.(me)?.has(PermissionsBitField.Flags.AttachFiles));
}

const noMentions = { parse: [], repliedUser: false };

function threadsImages(metadata) {
  // Prefer a single album, starting with the target, then its quote, then
  // the nearest selected ancestor. Do not mix different authors' photos.
  for (const { post } of selectPosts(metadata).reverse()) {
    if (post.images?.length) return post.images;
    if (post.quotedPost?.images?.length) return post.quotedPost.images;
  }
  return [];
}

const THREADS_VIDEO_NAME = "video.mp4";
// Discord takes 10 attachments per message and the card is one of them.
const MAX_ALBUM_PHOTOS = 9;

function threadsComponents({ url, name, alt, video, shown, more, rows, spoiler }) {
  const gallery = (urls, description) => new MediaGalleryBuilder().addItems(
    ...urls.map(url => ({ media: { url }, spoiler, ...(description ? { description } : {}) })),
  );
  const container = new ContainerBuilder()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`<${url}>`))
    .addMediaGalleryComponents(gallery([`attachment://${name}`], alt));
  if (video) {
    container.addMediaGalleryComponents(gallery([`attachment://${THREADS_VIDEO_NAME}`]));
  } else if (shown.length) {
    for (const src of shown) {
      const parsed = new URL(src);
      if (parsed.protocol === "attachment:") continue;
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
        throw new Error("Invalid Threads gallery URL");
      }
    }
    container.addMediaGalleryComponents(gallery(shown));
    if (more) container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ... ${t("preview.moreImages", { n: more })}`),
    );
  }
  if (rows?.length) container.addActionRowComponents(...rows);
  // Public cards use the same ordered children without the spoiler wrapper.
  return spoiler ? [container.setSpoiler(true).toJSON()] : container.toJSON().components;
}

function messageUploadLimit(message) {
  return Math.min(uploadLimitBytes(message.guild), message.attachmentSizeLimit ?? Infinity);
}

async function resolveThreadsCard(card, base, message, options) {
  const { canonicalUrl, metadata, spoiler = false, video = false } = card;
  const slices = base.panoramaImages;
  delete base.panoramaImages;
  const limit = messageUploadLimit(message);
  if (!canAttachCard(message) || !(limit > 0)) return base;
  let images = video ? [] : threadsImages(metadata);
  const sliced = images.length > 0 && slices?.length === images.length;
  const loading = images.length
    ? (options.loadThreadsPhotos || loadPhotos)(images.slice(0, MAX_ALBUM_PHOTOS), { keepOriginal: sliced }) : [];
  // Slices of one wide picture go out stitched. Any other album gets its card.
  if (sliced) {
    const photos = await loading;
    const stitched = photos.every(Boolean) &&
      await (options.stitchDownloaded || stitchDownloaded)(photos.map(photo => photo.original), message.guild);
    // The stitch only knows the server's limit. This message's may be lower.
    if (stitched && stitched.buffer.length <= limit) return withPanorama(base, stitched);
    for (const loaded of photos) if (loaded) delete loaded.original;
  }
  // One photo of the post's own is drawn into the card. Albums, photos borrowed
  // from a quote or parent, and hidden posts keep their separate gallery.
  const photo = !spoiler && !video && metadata.images?.length === 1 ? cardPhoto((await loading)[0]) : null;
  const [image, photos] = await Promise.all([
    renderThreadsCard(metadata, { render: options.renderThreadsCard, photo }), loading,
  ]);
  if (photo) images = [];
  const shown = images.slice(0, MAX_ALBUM_PHOTOS);
  const album = photo ? [] : photos.map(loaded => loaded?.data);
  if (!image || image.length > limit) return base;
  const name = spoiler ? "SPOILER_threads.png" : photo ? "threads.webp" : "threads.png";
  // A hidden post's words must not surface in search results.
  const alt = spoiler ? undefined : threadsAltText(metadata);
  const files = [new AttachmentBuilder(image, { name, description: alt })];
  // Upload the photos so they outlive Threads' expiring links. One that failed
  // to download, or no longer fits, stays a link in the same position.
  let used = image.length;
  if (album.reduce((sum, data) => sum + (data?.length || 0), used) > limit) {
    // One at a time: each holds a decoded photo.
    for (const [i, data] of album.entries()) if (data) album[i] = await shrinkPhoto(data);
  }
  for (const [i, data] of album.entries()) {
    if (!data || used + data.length > limit) continue;
    used += data.length;
    const photoName = `${spoiler ? "SPOILER_" : ""}photo${i + 1}.webp`;
    files.push(new AttachmentBuilder(data, { name: photoName }));
    shown[i] = `attachment://${photoName}`;
  }
  if (spoiler || video || photo || images.length) {
    try {
      const rows = spoiler ? card.rows : base.components;
      return {
        files,
        components: threadsComponents({
          url: canonicalUrl, name, alt, video, shown, more: images.length - shown.length, rows, spoiler,
        }),
        flags: base.flags | MessageFlags.IsComponentsV2, allowedMentions: noMentions,
      };
    } catch {
      return spoiler ? spoilerLink(canonicalUrl) : base;
    }
  }
  return {
    content: `<${canonicalUrl}>`, files,
    ...(base.components ? { components: base.components } : {}),
    flags: MessageFlags.SuppressEmbeds, allowedMentions: noMentions,
  };
}

// The card above, the playable upload below. Without both, the post keeps the
// embed + player or viewer chain it had before, reusing a finished download.
async function resolveThreadsVideo(card, base, message, options) {
  // Discord rejects the whole message when a file comes without the permission.
  if (!canAttachCard(message)) {
    return resolveOutgoing(base, message, { ...options, fetchVideoAttachment: async () => null });
  }
  const fetchVideo = options.fetchVideoAttachment || fetchVideoAttachment;
  const [video, body] = await Promise.all([
    fetchVideo(base.videoAttachment, message.guild),
    resolveThreadsCard(card, base, message, options),
  ]);
  // Together they must fit one upload. The player matters more than the card.
  const size = video && body.files ? video.buffer.length + body.files[0].attachment.length : 0;
  if (!video || body === base || size > messageUploadLimit(message)) {
    return resolveOutgoing(base, message, { ...options, fetchVideoAttachment: async () => video });
  }
  body.files.push(new AttachmentBuilder(video.buffer, { name: THREADS_VIDEO_NAME }));
  return body;
}

async function resolveOutgoing(payload, message, options = {}) {
  const { threadsCard, ...base } = payload;
  if (threadsCard?.video) return resolveThreadsVideo(threadsCard, base, message, options);
  if (threadsCard) return resolveThreadsCard(threadsCard, base, message, options);
  if (base.spoilerImages)
    return await resolveSpoilerImages(base, message, options);
  if (base.panoramaImages)
    return await resolvePanorama(base, message, options);
  const videoUrl = base.videoAttachment;
  let attachmentEmbeds = base.videoAttachmentEmbeds;
  const attachmentContent = base.videoAttachmentContent;
  const missContent = base.videoAttachmentMissContent;
  delete base.videoAttachment;
  delete base.videoAttachmentEmbeds;
  delete base.videoAttachmentContent;
  delete base.videoAttachmentMissContent;
  if (!videoUrl) return base;

  const fetchAttachment = options.fetchVideoAttachment || fetchVideoAttachment;
  const attachment = await fetchAttachment(videoUrl, message.guild);
  if (!attachment) {
    if (typeof missContent === "string" && missContent) {
      console.log(`[video] miss → fixer unfurl ${missContent}`);
      base.content = missContent;
      delete base.embeds;
    }
    return base;
  }

  base.files = [
    new AttachmentBuilder(attachment.buffer, { name: attachment.name }),
  ];
  // Instagram only learns the caption from the download itself.
  if (attachment.embeds) attachmentEmbeds = attachment.embeds;
  // Now that the video attached, pick how the caption rides with it:
  //   1. `videoAttachmentContent` (Bilibili) — a text info bar shown as message
  //      content ABOVE the player, replacing the embed box entirely (clickable
  //      title + mark, no duplicate cover).
  //   2. `videoAttachmentEmbeds` (Threads video-only) — a cover-less embed that
  //      replaces the fixer link.
  //   3. neither (Threads MIXED carousel, whose gallery differs from the video)
  //      — keep the original embeds untouched.
  if (typeof attachmentContent === "string" && attachmentContent) {
    base.content = attachmentContent;
    delete base.embeds;
  } else if (Array.isArray(attachmentEmbeds)) {
    base.embeds = attachmentEmbeds;
  }
  // Video-only posts carry the fixer URL as `content`; now that the video is a
  // real attachment, drop that link (and its secondary) so the post isn't a
  // bare player sitting under a link unfurl. (Skipped for the info-bar case —
  // that content isn't an http URL.)
  if (typeof base.content === "string" && base.content.startsWith("http")) {
    delete base.content;
    delete base.fallbackContent;
    delete base.fallbackContents;
  }
  return base;
}

async function postOutgoing(message, outgoing) {
  try {
    return REPLY_MODE === "send"
      ? await message.channel.send(outgoing)
      : await message.reply(outgoing);
  } catch (error) {
    const inferred = inferMissingPermissionsFromError(error);
    if (inferred.length > 0) logMissingChannelPermissions(message, inferred);
    throw error;
  }
}

// Discord rejects an upload over the guild's real limit with 40005 / HTTP 413.
function isUploadTooLarge(error) {
  return error?.code === 40005 || error?.status === 413;
}

async function sendPreviews(message, payloads, options = {}) {
  const missingPermissions = getMissingChannelPermissions(message);
  if (missingPermissions.length > 0) {
    logMissingChannelPermissions(message, missingPermissions);
    return false;
  }

  const sent = [];

  for (const payload of payloads) {
    let base = await resolveOutgoing(payload, message, options);

    let sentMessage;
    try {
      sentMessage = await postOutgoing(message, {
        ...base,
        allowedMentions: isComponentsV2(base) || payload.threadsCard
          ? noMentions : base.allowedMentions || { repliedUser: false },
      });
    } catch (error) {
      const rejectedV2 = isComponentsV2(base) && ([50035, 30015].includes(error?.code) || isUploadTooLarge(error));
      if (payload.threadsCard && base.files && (rejectedV2 || isUploadTooLarge(error))) {
        const { threadsCard, panoramaImages, ...fallback } = payload;
        if (threadsCard.video) {
          // Too large: assume the video is at fault. Otherwise only the layout
          // was refused, and the embed can still carry the same download.
          const sent = isUploadTooLarge(error) ? null
            : base.files.find(file => file.name === THREADS_VIDEO_NAME);
          base = await resolveOutgoing(fallback, message, {
            ...options,
            fetchVideoAttachment: async () => sent ? { buffer: sent.attachment, name: sent.name } : null,
          });
        } else {
          base = threadsCard.spoiler ? spoilerLink(threadsCard.canonicalUrl) : fallback;
        }
      } else if (rejectedV2) {
        // Rejected hidden previews must never re-enter the public fallback chain.
        base = spoilerLink(payload.sourceUrl);
      } else {
        // The attached video was over what Discord actually accepts here (our
        // per-tier cap is a guess). Resend as if the download had missed, so the
        // post still gets its fixer/cover preview instead of nothing at all.
        if (!isUploadTooLarge(error) || !payload.videoAttachment || !base.files)
          throw error;
        const bytes = base.files[0]?.attachment?.length ?? "?";
        console.log(
          `[video] upload rejected 413 bytes=${bytes} tier=${message.guild?.premiumTier ?? "?"} guild=${message.guild?.id ?? "?"} → resend without video`,
        );
        base = await resolveOutgoing(payload, message, {
          ...options,
          fetchVideoAttachment: async () => null,
        });
      }
      sentMessage = await postOutgoing(message, {
        ...base,
        allowedMentions: noMentions,
      });
    }

    // A resolved video attachment adds `files` and clears the fixer `content`,
    // so a successful upload counts as a pre-rendered (not url-only) preview and
    // skips the empty-embed delete path.
    const isUrlOnly = Boolean(
      base.content &&
      !base.embeds &&
      !base.files &&
      base.content.startsWith("http"),
    );
    sent.push({
      sentMessage,
      isUrlOnly,
      fallbackContents: Array.isArray(base.fallbackContents)
        ? base.fallbackContents.filter(
            (candidate) =>
              typeof candidate === "string" && candidate.startsWith("http"),
          )
        : typeof base.fallbackContent === "string" && base.fallbackContent
          ? [base.fallbackContent]
          : [],
      viewerValidation: base.viewerValidation ?? null,
      viewerRequiresMedia: base.viewerRequiresMedia ?? null,
      embedFallback: base.embedFallback ?? null,
      recoverUrls: Array.isArray(base.recoverUrls) ? base.recoverUrls : null,
      recoverEmbedOptions: base.recoverEmbedOptions ?? null,
      recoverStrategy: base.recoverStrategy ?? null,
      placeholderFallback: base.placeholderFallback ?? null,
      sourceUrl: base.sourceUrl ?? null,
    });
  }

  return sent;
}

async function apologyReply(originalMessage) {
  try {
    await originalMessage.reply({
      content: t("preview.failed"),
      allowedMentions: { repliedUser: false },
    });
  } catch (error) {
    console.warn("[preview] could not send apology:", error.message);
  }
}

async function tryEmbedFallback(target, fallback, label) {
  if (!fallback) return false;
  try {
    await target.edit({
      content: "",
      ...fallback,
      allowedMentions: noMentions,
    });
    console.log(`[preview] ${label} used ${target.id}`);
    return true;
  } catch (error) {
    console.warn(`[preview] could not edit to ${label}:`, error.message);
    return false;
  }
}

// Folds whatever the weak viewer card DID have (usually the caption) into the
// recovered embed, so a cover-only recovery doesn't throw away text we already
// saw. Mutates and returns the builder.
function mergeWeakCardInto(embed, weakFloor) {
  if (!weakFloor) return embed;
  if (!embed.data.description && weakFloor.description) {
    embed.setDescription(trimDescription(weakFloor.description, 1024));
  }
  if (!embed.data.author && weakFloor.author) {
    embed.setAuthor({ name: trimDescription(weakFloor.author, 256) });
  }
  if (!embed.data.title && weakFloor.title) {
    embed.setTitle(trimDescription(weakFloor.title, 256));
  }
  return embed;
}

async function tryOgRecover(
  target,
  recoverUrls,
  sourceUrl,
  embedOptions,
  strategy,
  weakFloor = null,
) {
  if (!Array.isArray(recoverUrls) || recoverUrls.length === 0) return false;
  let recovered;
  try {
    recovered = await tryRecoverEmbedFromUrls(recoverUrls, {
      ...(strategy || {}),
      sourceUrl: sourceUrl || recoverUrls[0],
      embedOptions: embedOptions || undefined,
    });
  } catch (error) {
    console.warn("[preview] og-recover threw:", error.message);
    return false;
  }
  if (!recovered) return false;
  try {
    await target.edit({
      content: "",
      embeds: [mergeWeakCardInto(recovered.embed, weakFloor)],
      allowedMentions: { repliedUser: false },
    });
    console.log(
      `[preview] og-recover used target=${target.id} source=${recovered.source}`,
    );
    return true;
  } catch (error) {
    console.warn("[preview] og-recover edit failed:", error.message);
    return false;
  }
}

// One-line snapshot of what the viewer actually served, so an unknown failure
// wording can be added to viewer-cards.js from the log alone.
function describeCard(embeds) {
  const embed = Array.isArray(embeds) ? embeds[0] : null;
  if (!embed) return "none";
  const { title, description } = collectEmbedText(embed);
  const text = [title, description].filter(Boolean).join(" / ").slice(0, 120);
  return `"${text}" media=${embedHasMedia(embed) ? "yes" : "no"}`;
}

// Remembers a half-useful card: the URL that produced it (to put it back) and
// the text it showed (to graft onto a later cover-only recovery).
function buildWeakFloor(content, layer, embeds) {
  const embed = Array.isArray(embeds) ? embeds[0] : null;
  const { title, description, author } = embed
    ? collectEmbedText(embed)
    : { title: "", description: "", author: "" };
  return { content, layer, title, description, author };
}

// Re-posts the viewer URL whose card was only half-useful (caption, no cover).
// Discord re-unfurls from its own cache, so the card comes back as it was.
async function tryRestoreWeakCard(target, weakFloor) {
  if (!weakFloor || typeof weakFloor.content !== "string") return false;
  try {
    await target.edit({
      content: weakFloor.content,
      embeds: [],
      allowedMentions: { repliedUser: false },
    });
    console.log(
      `[preview] weak card restored ${target.id} from=${weakFloor.layer}`,
    );
    return true;
  } catch (error) {
    console.warn("[preview] could not restore weak card:", error.message);
    return false;
  }
}

async function checkAndHandleEmptyEmbeds(originalMessage, sent) {
  const urlMessages = sent.filter((s) => s.isUrlOnly);
  // If we sent only pre-rendered embed payloads, there's nothing to verify.
  if (urlMessages.length === 0) return { allSucceeded: true };

  let allSucceeded = true;

  await new Promise((resolve) => setTimeout(resolve, EMBED_CHECK_DELAY_MS));

  for (const item of urlMessages) {
    const {
      sentMessage,
      fallbackContents,
      viewerValidation,
      viewerRequiresMedia,
      embedFallback,
      recoverUrls,
      recoverEmbedOptions,
      recoverStrategy,
      placeholderFallback,
      sourceUrl,
    } = item;
    // May be a lookup promise started at payload build; resolved by now.
    const validationOptions = {
      requireMedia: (await viewerRequiresMedia) === true,
    };

    let fetched;
    try {
      fetched = await sentMessage.fetch();
    } catch (error) {
      console.warn(
        `[preview] empty-embed fetch failed id=${sentMessage.id} reason=${error.message}`,
      );
      continue;
    }

    const platform = viewerValidation || "generic";
    const firstVerdict = await classifyViewerPreviewChecked(
      fetched.embeds,
      viewerValidation,
      validationOptions,
    );
    if (firstVerdict.useful) {
      console.log(
        `[preview] chain resolved platform=${platform} layer=viewer1`,
      );
      continue;
    }

    console.log(
      `[preview] empty-or-useless-embed detected ${fetched.id} platform=${platform} quality=${firstVerdict.quality} reason=${firstVerdict.reason} card=${describeCard(fetched.embeds)}`,
    );

    let current = fetched;
    // A "weak" card (real caption, no media) is a floor, not a success: we keep
    // walking the chain for a full card and come back to it only if every
    // richer layer fails, so strict detection never costs the user a preview
    // they already had.
    let weakFloor =
      firstVerdict.quality === "weak"
        ? buildWeakFloor(fetched.content, "viewer1", fetched.embeds)
        : null;

    let viewerSucceeded = false;
    let viewerLayer = 1;
    for (const fallbackContent of fallbackContents || []) {
      viewerLayer += 1;
      console.log(`[preview] trying fallback url ${current.id}`);
      try {
        await current.edit({
          content: fallbackContent,
          allowedMentions: { repliedUser: false },
        });
      } catch (error) {
        console.warn("[preview] could not edit to fallback:", error.message);
      }

      await new Promise((resolve) => setTimeout(resolve, EMBED_CHECK_DELAY_MS));

      try {
        current = await current.fetch();
      } catch (error) {
        console.warn(
          `[preview] refetch after fallback failed id=${current.id} reason=${error.message}`,
        );
      }

      const verdict = await classifyViewerPreviewChecked(
        current?.embeds,
        viewerValidation,
        validationOptions,
      );
      if (verdict.useful) {
        console.log(
          `[preview] chain resolved platform=${platform} layer=viewer${viewerLayer}`,
        );
        viewerSucceeded = true;
        break;
      }
      if (verdict.quality === "weak" && !weakFloor) {
        weakFloor = buildWeakFloor(
          fallbackContent,
          `viewer${viewerLayer}`,
          current?.embeds,
        );
      }
      console.log(
        `[preview] fallback url empty or useless ${current.id} reason=${verdict.reason}`,
      );
    }
    if (viewerSucceeded) continue;

    if (await tryEmbedFallback(current, embedFallback, "embed fallback")) {
      console.log(
        `[preview] chain resolved platform=${platform} layer=embed-fallback`,
      );
      continue;
    }

    if (
      await tryOgRecover(
        current,
        recoverUrls,
        sourceUrl,
        recoverEmbedOptions,
        recoverStrategy,
        weakFloor,
      )
    ) {
      console.log(
        `[preview] chain resolved platform=${platform} layer=og-recover`,
      );
      continue;
    }

    // Nothing richer worked — put the half-good viewer card back.
    if (await tryRestoreWeakCard(current, weakFloor)) {
      console.log(
        `[preview] chain resolved platform=${platform} layer=weak-${weakFloor.layer}`,
      );
      continue;
    }

    // A placeholder carries no post content (just a link card), so it ranks
    // below OG recovery — unlike `embedFallback`, which holds real metadata.
    if (
      await tryEmbedFallback(
        current,
        placeholderFallback,
        "placeholder fallback",
      )
    ) {
      console.log(
        `[preview] chain resolved platform=${platform} layer=placeholder`,
      );
      continue;
    }

    console.warn(
      `[preview] chain exhausted platform=${platform} ${sourceUrl || ""}`,
    );
    try {
      await current.delete();
    } catch (error) {
      console.warn(
        "[preview] could not delete empty embed message:",
        error.message,
      );
    }
    await apologyReply(originalMessage);
    allSucceeded = false;
  }

  return { allSucceeded };
}

module.exports = {
  REQUIRED_CHANNEL_PERMISSIONS,
  recentReplies,
  inFlightReplies,
  buildReplyCacheKey,
  buildMessageProcessingKey,
  cleanupRecentReplies,
  shouldSkipRecentReply,
  markRecentReplies,
  describeMessageLocation,
  getMissingChannelPermissions,
  logMissingChannelPermissions,
  inferMissingPermissionsFromError,
  suppressOriginalEmbeds,
  canSuppressEmbeds,
  isUsefulThreadsViewerEmbed,
  isUsefulInstagramViewerEmbed,
  isUsefulTwitterViewerEmbed,
  classifyViewerPreview,
  classifyViewerPreviewChecked,
  isViewerPreviewUseful,
  resolveOutgoing,
  sendPreviews,
  apologyReply,
  checkAndHandleEmptyEmbeds,
};
