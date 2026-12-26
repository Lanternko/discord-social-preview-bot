const {
  VIDEO_ATTACHMENT_ENABLED,
  VIDEO_ATTACHMENT_GUILD_IDS,
  VIDEO_ATTACHMENT_MAX_BYTES,
  VIDEO_ATTACHMENT_MAX_CONCURRENT,
  VIDEO_ATTACHMENT_TIMEOUT_MS,
  SOCIAL_VIDEO_ENABLED,
} = require("./config");
const social = require("./social-video");
const { buildInstagramLeadEmbed } = require("./embeds");

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

// Per-message upload cap by guild boost tier (MiB). A bot uploading to a guild
// is bound by that guild's tier — not by any Nitro the poster may have. Tiers
// 0/1 are nominally 25 MiB, but Discord really cuts at 20 MiB there: in the
// 2026-09 logs 20,577,618 B went through and 20,983,967 B (20 MiB + 12 KB) got
// 413. 19.9 leaves ~100 KB headroom. A 413 anyway is caught in sendPreviews and
// resent without the video.
const UPLOAD_LIMIT_MIB_BY_TIER = { 0: 19.9, 1: 19.9, 2: 50, 3: 100 };

function uploadLimitBytes(guild) {
  const tier = guild?.premiumTier ?? 0;
  const mib = UPLOAD_LIMIT_MIB_BY_TIER[tier] ?? UPLOAD_LIMIT_MIB_BY_TIER[0];
  return Math.floor(mib * 1024 * 1024);
}

function isGuildVideoAllowed(guild) {
  if (!VIDEO_ATTACHMENT_ENABLED) return false;
  if (!guild) return false; // no guild context (DM) → can't know the limit
  if (VIDEO_ATTACHMENT_GUILD_IDS.length === 0) return true; // empty allowlist = all
  return VIDEO_ATTACHMENT_GUILD_IDS.includes(guild.id);
}

// Effective byte cap: the guild's Discord limit, optionally lowered further by
// the VIDEO_ATTACHMENT_MAX_BYTES override (never raised above the guild limit).
function effectiveMaxBytes(guild) {
  const guildLimit = uploadLimitBytes(guild);
  return VIDEO_ATTACHMENT_MAX_BYTES > 0
    ? Math.min(VIDEO_ATTACHMENT_MAX_BYTES, guildLimit)
    : guildLimit;
}

// Global cap on simultaneous downloads. A flood of video links can't pile up:
// once this is saturated, extra posts fall straight back to the fixer link.
let inFlight = 0;

// Stream the body, aborting the moment it exceeds maxBytes — so a missing or
// lying Content-Length can't make us buffer an unbounded download.
async function readCapped(response, maxBytes) {
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

// An Instagram post page → its mp4 via yt-dlp, shrunk to this guild's limit when
// needed, plus a caption card. Null → the caller's viewer chain. Never throws.
async function fetchInstagramVideo(pageUrl, guild) {
  if (!SOCIAL_VIDEO_ENABLED || !isGuildVideoAllowed(guild)) return null;
  try {
    const source = social.toSocialVideoSource(pageUrl);
    if (!source) return null;
    const video = await social.fetchSocialVideo(source.url);
    if (!video.ok) return null;
    const buffer = await social.readVideoWithin(video.file, effectiveMaxBytes(guild));
    if (!buffer) return null;
    console.log(
      `[video] instagram attached bytes=${buffer.length} original=${video.bytes} cached=${Boolean(video.cached)} guild=${guild.id}`,
    );
    const { uploader, handle, description } = video.meta;
    return {
      buffer,
      name: "video.mp4",
      embeds: [
        buildInstagramLeadEmbed(source.url, {
          username: handle,
          fullName: uploader === handle ? null : uploader,
          caption: description,
        }),
      ],
    };
  } catch (error) {
    console.warn(`[video] instagram failed: ${error.message} → viewer`);
    return null;
  }
}

// Download `url` as a Discord-uploadable video attachment, or return null to
// signal the caller should fall back to the fixer link. Never throws.
async function fetchVideoAttachment(url, guild) {
  if (url?.instagramPage) return fetchInstagramVideo(url.instagramPage, guild);
  // Both of these used to return null silently, which made "the video just
  // doesn't play" impossible to tell apart from "the probe found no video".
  if (!url) {
    console.log("[video] no direct mp4 url from probe → fixer");
    return null;
  }
  if (!isGuildVideoAllowed(guild)) {
    console.log(
      `[video] guild not allowed guild=${guild?.id ?? "dm"} → fixer`,
    );
    return null;
  }
  if (inFlight >= VIDEO_ATTACHMENT_MAX_CONCURRENT) {
    console.log(
      `[video] skip (concurrency ${inFlight}/${VIDEO_ATTACHMENT_MAX_CONCURRENT}) → fixer`,
    );
    return null;
  }

  const maxBytes = effectiveMaxBytes(guild);
  inFlight += 1;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    VIDEO_ATTACHMENT_TIMEOUT_MS,
  );
  try {
    // Cheap pre-check: reject oversize on the HEAD, before downloading a byte.
    try {
      const head = await fetch(url, {
        method: "HEAD",
        redirect: "follow",
        signal: controller.signal,
        headers: { "User-Agent": BROWSER_UA },
      });
      const len = Number(head.headers.get("content-length") || 0);
      if (len > maxBytes) {
        console.log(`[video] too big ${len}B > ${maxBytes}B → fixer`);
        return null;
      }
    } catch {
      // HEAD unsupported / blocked — fall through to the capped GET below.
    }

    const res = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": BROWSER_UA },
    });
    if (!res.ok || !res.body) {
      console.log(`[video] fetch ${res.status} → fixer`);
      return null;
    }
    const buffer = await readCapped(res, maxBytes);
    if (!buffer) {
      console.log(`[video] exceeded ${maxBytes}B mid-download → fixer`);
      return null;
    }
    console.log(
      `[video] attached bytes=${buffer.length} guild=${guild?.id ?? "?"}`,
    );
    return { buffer, name: "video.mp4" };
  } catch (error) {
    console.warn(`[video] fetch failed: ${error.message} → fixer`);
    return null;
  } finally {
    clearTimeout(timer);
    inFlight -= 1;
  }
}

module.exports = {
  uploadLimitBytes,
  readCapped,
  isGuildVideoAllowed,
  effectiveMaxBytes,
  fetchVideoAttachment,
};
