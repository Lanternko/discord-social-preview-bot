const { THREADS_TEXT_CARD_ENABLED, THREADS_VIEWER_HOSTS, MULTI_IMAGE_PREVIEW_COUNT } = require("../config");
const { replaceHostFixer } = require("../url-routing");
const { resolveThreadsUrl, canonicalizeThreadsPostUrl } = require("../threads-url");
const { fetchThreadsMetadata, isThreadsLoginWall, isContentlessStub } = require("../probe");
const { escapeDiscordText, trimDescription } = require("../utils");
const { isPanoramaCandidate } = require("../panorama");
// Module reference (not destructured) so the smoke tests can stub the fetch.
const ogFallback = require("../og-fallback");
const {
  buildThreadsCompactEmbed,
  buildThreadsMediaEmbed,
  buildThreadsCarouselEmbeds,
} = require("../embeds");
const { t } = require("../system-text");

function buildTailHint(hiddenImages, hasVideo) {
  const parts = [];
  if (hiddenImages > 0) parts.push(t("preview.moreImages", { n: hiddenImages }));
  if (hasVideo) parts.push(t("preview.video"));
  if (!parts.length) return null;
  return `... ${parts.join(" + ")}`;
}

// A shared Threads link often points at a reply, and Threads' og:description
// then carries the punchline alone — the post being answered never reaches the
// preview, so the reply reads as a non-sequitur. The probe hands back the
// ancestor chain; render it as a quote above the reply.
const MAX_QUOTED_ANCESTORS = 2;
const ANCESTOR_TEXT_LIMIT = 500;

function postBody(post) {
  return post.description || post.postText || post.text || post.quotedPost?.text || null;
}

function quoteAncestor(ancestor, format) {
  const header = ancestor.author ? `**${format("@" + ancestor.author)}**` : `**${t("threads.originalPost")}**`;
  const text = postBody(ancestor);
  const body = text
    ? format(trimDescription(text, ANCESTOR_TEXT_LIMIT))
    : t("threads.noText");
  return [header, ...body.split("\n")].map((line) => `> ${line}`).join("\n");
}

function buildReplyDescription(metadata, format = escapeDiscordText) {
  const ancestors = (metadata.ancestors || []).filter(
    (ancestor) => ancestor && (postBody(ancestor) || ancestor.author),
  );
  if (!ancestors.length) return null;

  // A deep chain would bury the reply itself, so keep the root (what the
  // thread is about) and the direct parent (what the reply answers).
  const quoted =
    ancestors.length > MAX_QUOTED_ANCESTORS
      ? [ancestors[0], ancestors[ancestors.length - 1]]
      : ancestors;
  const skipped = ancestors.length - quoted.length;

  const blocks = [];
  quoted.forEach((ancestor, index) => {
    blocks.push(quoteAncestor(ancestor, format));
    if (index === 0 && skipped > 0) {
      blocks.push(`> ⋯${t("threads.skippedReplies", { n: skipped })}`);
    }
  });

  const ownText = format(postBody(metadata));
  blocks.push(`↳ ${ownText || t("threads.replyNoText")}`);
  return blocks.join("\n\n");
}

function threadsEmbedText(metadata) {
  return buildReplyDescription(metadata) || escapeDiscordText(postBody(metadata));
}

function plainPosts(metadata) {
  const { selectPosts } = require("../threads-card");
  return selectPosts(metadata).map(({ post }) => {
    const text = post.text || post.postText || post.description;
    const quote = post.quotedPost;
    return [
      text && (post.author ? `@${post.author}\n${text}` : text),
      quote?.text && `↳ ${quote.author ? "@" + quote.author + " " : ""}${quote.text}`,
    ].filter(Boolean).join("\n");
  }).filter(Boolean);
}

// Discord's search reads a picture's alt text, never its pixels. The shared
// post goes first so a long thread can't push it past the 1024 limit.
function threadsAltText(metadata) {
  return trimDescription(plainPosts(metadata).reverse().join("\n\n"), 1024).toWellFormed() || undefined;
}

// What the card's description shows — the reply quoted under its ancestors —
// and so what the translate button translates and 查看原文 restores.
function threadsCardText(metadata, plain = false) {
  if (!metadata) return null;
  if (plain) return plainPosts(metadata).join("\n\n") || null;
  return buildReplyDescription(metadata, text => text) || postBody(metadata);
}

// The translate button's post ref. Its id carries the author along with the
// shortcode, so a click can rebuild the post URL without any stored state.
// Foreign-language detection reads the raw texts, not the card text, so the
// Chinese reply labels don't dilute it.
function threadsPostRef(url, metadata) {
  const author = threadsAuthorFromUrl(url);
  const code = new URL(url).pathname.match(/\/post\/([A-Za-z0-9_-]+)/)?.[1];
  if (!author || !code || !/^[A-Za-z0-9._]{1,64}$/.test(author)) return null;
  const texts = [
    ...(metadata.ancestors || []).flatMap((ancestor) => [ancestor?.text, ancestor?.quotedPost?.text]),
    metadata.text || metadata.postText || metadata.description,
    metadata.quotedPost?.text,
  ].filter(Boolean);
  return { source: "threads", id: `${author}/${code}`, text: texts.join("\n") };
}

function buildThreadsViewerUrls(url) {
  return THREADS_VIEWER_HOSTS.map((host) => replaceHostFixer(url, host));
}


// The canonical permalink is /@user/post/ID, so the author survives even when
// every fetch came back empty — the card should at least say whose post it is.
function threadsAuthorFromUrl(url) {
  try {
    const match = new URL(url).pathname.match(/^\/@([^/]+)\/post\//);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

// A walled post's author page is usually still public, so its og:image gives
// the fallback card a face. Only ever fetched on the already-failed path, on
// the official host, for a username that passed a strict charset check.
const AVATAR_TIMEOUT_MS = 3000;
const AVATAR_CACHE_TTL_MS = 60 * 60 * 1000;
const AVATAR_CACHE_MAX = 200;
const AVATAR_HOST_RE = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/i;
const avatarCache = new Map();

function isSafeAvatarUrl(imageUrl) {
  try {
    const parsed = new URL(imageUrl);
    return parsed.protocol === "https:" && AVATAR_HOST_RE.test(parsed.hostname);
  } catch {
    return false;
  }
}

async function fetchThreadsAvatar(author) {
  if (!author || !/^[A-Za-z0-9._]{1,64}$/.test(author)) return null;
  const cached = avatarCache.get(author);
  if (cached && Date.now() - cached.at < AVATAR_CACHE_TTL_MS) {
    return cached.url;
  }

  let avatarUrl = null;
  try {
    const meta = await ogFallback.fetchOgMetadata(
      `https://www.threads.com/@${author}`,
      { timeoutMs: AVATAR_TIMEOUT_MS },
    );
    avatarUrl = isSafeAvatarUrl(meta?.image) ? meta.image : null;
  } catch (error) {
    console.log(`[preview] threads avatar miss @${author}: ${error.message}`);
  }

  if (avatarCache.size >= AVATAR_CACHE_MAX) {
    avatarCache.delete(avatarCache.keys().next().value);
  }
  avatarCache.set(author, { url: avatarUrl, at: Date.now() });
  return avatarUrl;
}

function buildThreadsLocalFallback(
  url,
  metadata = null,
  video = false,
  { walled = false, avatarUrl = null } = {},
) {
  const author = threadsAuthorFromUrl(url);
  const kind = t(video ? "threads.videoPost" : "threads.post");
  const title = metadata?.title || (author ? t("threads.postBy", { author, kind }) : kind);
  const body = metadata && threadsEmbedText(metadata);
  const embed = buildThreadsCompactEmbed(url, {
    title: escapeDiscordText(title),
    description: body || t(walled ? "threads.walled" : "preview.unavailable"),
  });
  if (author) {
    embed.setAuthor({
      name: escapeDiscordText(`@${author}`),
      url: `https://www.threads.com/@${encodeURIComponent(author)}`,
      ...(avatarUrl ? { iconURL: avatarUrl } : {}),
    });
    if (avatarUrl) embed.setThumbnail(avatarUrl);
  }
  if (video) {
    const description = body
      ? `${trimDescription(body, 3900)}\n\n${t("threads.videoUnavailable")}`
      : t("threads.videoUnavailable");
    embed.setDescription(description);
  }
  return { embeds: [embed] };
}

// Picks the card for a fetched post — see the routing order note inside.
function buildThreadsCardPayload(canonicalUrl, rawMetadata, viewerUrls) {
  // Escape individual fields, never the assembled Markdown or the original
  // metadata used by the PNG renderer and the translation model.
  const metadata = {
    ...rawMetadata,
    title: escapeDiscordText(rawMetadata.title),
    description: threadsEmbedText(rawMetadata),
  };
  if (rawMetadata.ancestors?.length) {
    console.log(
      `[preview] threads-reply-context ancestors=${rawMetadata.ancestors.length} ${canonicalUrl}`,
    );
  }
  const hasVideo = Boolean(metadata.video) || metadata.videoCount > 0;
  const isTextOnly = !metadata.image && !hasVideo;

  if (isTextOnly || (metadata.twitterCard === "summary" && !hasVideo)) {
    const logLabel = isTextOnly ? "threads-text-only" : "threads-compact";
    console.log(
      `[preview] ${logLabel} ${metadata.twitterCard} ${canonicalUrl}`,
    );
    return { embeds: [buildThreadsCompactEmbed(canonicalUrl, metadata)] };
  }

  // This order is load-bearing: a mixed multi-image/video post retains its
  // carousel while also attempting the direct video attachment.
  if (metadata.imageCount > 1) {
    const videoAttachment = hasVideo ? metadata.video : undefined;
    const allImages =
      metadata.images && metadata.images.length > 1
        ? metadata.images.slice(0, 10)
        : null;

    if (allImages) {
      const previewImages = allImages.slice(0, MULTI_IMAGE_PREVIEW_COUNT);
      const hiddenImages = Math.max(
        0,
        (metadata.imageCount || allImages.length) - previewImages.length,
      );
      const tailHint = buildTailHint(hiddenImages, false);
      console.log(
        `[preview] threads-multi-image carousel count=${previewImages.length}/${allImages.length} hasVideo=${Boolean(hasVideo)} videoAttach=${Boolean(videoAttachment)} hint=${tailHint ? `"${tailHint}"` : "none"} ${canonicalUrl}`,
      );
      // Equal-size image-only slides may be one wide picture split up;
      // discord-io stitches them if the seams line up (all slides, not just
      // the previewed ones), and keeps this carousel otherwise.
      const panorama =
        !hasVideo &&
        allImages.length === metadata.imageCount &&
        isPanoramaCandidate(metadata.imageSizes);
      if (panorama) console.log(`[preview] threads panorama? ${canonicalUrl}`);
      return {
        ...(videoAttachment ? { videoAttachment } : {}),
        ...(panorama ? { panoramaImages: allImages } : {}),
        embeds: buildThreadsCarouselEmbeds(
          canonicalUrl,
          metadata,
          previewImages,
          tailHint,
        ),
      };
    }

    const fallbackEmbed = buildThreadsMediaEmbed(canonicalUrl, metadata);
    const fallbackHint = buildTailHint(
      Math.max(0, (metadata.imageCount || 1) - 1),
      false,
    );
    if (fallbackHint) {
      const existing = fallbackEmbed.data?.description;
      fallbackEmbed.setDescription(
        existing ? `${existing}\n\n${fallbackHint}` : fallbackHint,
      );
    }
    console.log(
      `[preview] threads-multi-image fallback hasVideo=${Boolean(hasVideo)} videoAttach=${Boolean(videoAttachment)} hint=${fallbackHint ? `"${fallbackHint}"` : "none"} ${canonicalUrl}`,
    );
    return {
      ...(videoAttachment ? { videoAttachment } : {}),
      embeds: [fallbackEmbed],
    };
  }

  if (metadata.video || metadata.videoCount > 0) {
    console.log(`[preview] threads-video ${canonicalUrl}`);
    const videoEmbed = buildThreadsCompactEmbed(canonicalUrl, metadata);
    if (!metadata.title) videoEmbed.setTitle(t("threads.videoPost"));
    return {
      ...(metadata.video ? { videoAttachment: metadata.video } : {}),
      videoAttachmentEmbeds: [videoEmbed],
      content: viewerUrls[0],
      fallbackContents: viewerUrls.slice(1),
      viewerValidation: "threads",
      embedFallback: buildThreadsLocalFallback(canonicalUrl, rawMetadata, true),
      sourceUrl: canonicalUrl,
    };
  }

  if (
    metadata.twitterCard === "summary_large_image" &&
    metadata.image &&
    metadata.imageCount <= 1
  ) {
    console.log(`[preview] threads-single-image ${canonicalUrl}`);
    return { embeds: [buildThreadsMediaEmbed(canonicalUrl, metadata)] };
  }

  console.log(
    `[preview] threads-generic ${metadata.twitterCard} ${canonicalUrl}`,
  );
  return { embeds: [buildThreadsCompactEmbed(canonicalUrl, metadata)] };
}

// Attach the card candidate only after the legacy router has chosen its
// fallback. A video-only post gets the card above its player; photos mixed
// with a video and viewer chains keep their own layout. A panorama candidate
// uses its card when the slices turn out not to join up.
function cardCandidate(url, raw, payload) {
  const canonicalUrl = canonicalizeThreadsPostUrl(url);
  const video = Boolean(payload.videoAttachment && !payload.embeds);
  if (!THREADS_TEXT_CARD_ENABLED || !canonicalUrl || !(payload.embeds || video) ||
      (!video && (raw.video || raw.videoCount > 0)) ||
      raw.walled || isThreadsLoginWall(raw) || isContentlessStub(raw)) return null;

  const text = raw.text || raw.postText || raw.description;
  const author = raw.author || threadsAuthorFromUrl(canonicalUrl);
  if (video) {
    return {
      canonicalUrl, video,
      metadata: { ...raw, author, text, images: [], imageCount: 0, video: null, videoCount: 0 },
    };
  }
  // OG can point at the author's avatar. Only a real slide or a large-image
  // card identifies attached media when the DOM probe supplies no candidates.
  let images = raw.images?.length ? raw.images :
    raw.twitterCard === "summary_large_image" && raw.image ? [raw.image] : [];
  if (raw.imageCount > images.length || (!text && !images.length && !raw.quotedPost)) return null;
  // The DOM media supplement can see an image nested in the quoted post.
  // Keep it in the fallback embed without treating it as a target slide.
  if (raw.mediaFromProbe && raw.quotedPost?.images?.length) {
    const quoted = new Set(raw.quotedPost.images.map(src => src.split("?")[0]));
    images = images.filter(src => !quoted.has(src.split("?")[0]));
  }
  return {
    canonicalUrl,
    metadata: {
      ...raw, author, text, images, imageCount: images.length,
    },
  };
}

async function buildThreadsPayload(url) {
  return buildResolvedThreadsPayload(await resolveThreadsUrl(url));
}

async function buildResolvedThreadsPayload(canonicalUrl) {
  const viewerUrls = buildThreadsViewerUrls(canonicalUrl);
  let walled = false;

  try {
    const rawMetadata = await fetchThreadsMetadata(canonicalUrl);
    const post = threadsPostRef(canonicalUrl, rawMetadata);
    const payload = buildThreadsCardPayload(canonicalUrl, rawMetadata, viewerUrls);
    const threadsCard = cardCandidate(canonicalUrl, rawMetadata, payload);
    if (threadsCard) payload.threadsCard = threadsCard;
    if (!post) return payload;
    // Lazy: translation-preview reads threadsCardText from this module.
    const { addTranslationButton } = require("../translation-preview");
    return addTranslationButton(payload, post);
  } catch (error) {
    console.warn(
      `Could not fetch Threads metadata for ${canonicalUrl}:`,
      error.message,
    );
    walled = Boolean(error.walled);
  }

  // Discord unfurls viewer URLs. The bot intentionally never fetches viewer
  // HTML, keeping the SSRF boundary on the official host (share URL + the
  // author's profile page for the avatar).
  const avatarUrl = await fetchThreadsAvatar(threadsAuthorFromUrl(canonicalUrl));
  console.log(
    `[preview] threads viewer fallback walled=${walled} avatar=${Boolean(avatarUrl)} ${canonicalUrl}`,
  );
  return {
    content: viewerUrls[0],
    fallbackContents: viewerUrls.slice(1),
    viewerValidation: "threads",
    embedFallback: buildThreadsLocalFallback(canonicalUrl, null, false, {
      walled,
      avatarUrl,
    }),
    sourceUrl: canonicalUrl,
  };
}

module.exports = {
  buildThreadsPayload,
  buildResolvedThreadsPayload,
  threadsEmbedText,
  buildReplyDescription,
  buildThreadsViewerUrls,
  buildThreadsLocalFallback,
  threadsAuthorFromUrl,
  threadsCardText,
  threadsAltText,
  threadsPostRef,
  resetThreadsAvatarCacheForTests: () => avatarCache.clear(),
};
