// Videos the bot can only reach through yt-dlp (Instagram has no mp4 URL we
// can build ourselves). Used by two callers: the Instagram preview (upload the
// real mp4 instead of betting on a third-party viewer) and ai/video-context.js
// (西寶 watching a video she is asked about).
//
// Every result lands in a small on-disk cache, so a reel that was previewed and
// is then asked about is downloaded once. fetchSocialVideo never throws: callers
// get { ok: false, reason } and fall back.
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fsp = require("node:fs").promises;
const path = require("node:path");
const {
  YT_DLP_PATH,
  VIDEO_CACHE_DIR,
  VIDEO_CACHE_TTL_MS,
  VIDEO_CACHE_MAX_BYTES,
} = require("./config");
const { canonicalizeInstagramPostUrl } = require("./instagram-url");

const DOWNLOAD_TIMEOUT_MS = 30_000;
const SHRINK_TIMEOUT_MS = 45_000;
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
const MAX_VIDEO_SECONDS = 1200;
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_CONCURRENT = 2;
// Below this a phone-sized video is mush; the viewer chain is the better answer.
const MIN_SHRINK_VIDEO_KBPS = 300;
const SHRINK_AUDIO_KBPS = 96;

// yt-dlp and ffmpeg parse untrusted input; they get no API keys or bot token.
function childEnv() {
  const { PATH, HOME, LANG, TMPDIR } = process.env;
  return { PATH, HOME, LANG, TMPDIR };
}

// argv array, no shell. The child leads its own process group so a timeout
// also takes down the ffmpeg that yt-dlp spawns for merging.
function runCommand(command, args, { timeoutMs }) {
  return new Promise((resolve) => {
    const grouped = process.platform !== "win32";
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv(),
      detached: grouped,
      windowsHide: true,
    });
    const out = [];
    let outBytes = 0;
    let err = "";
    let killedFor = null;
    const kill = (why) => {
      killedFor ||= why;
      try {
        if (grouped) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => kill("timeout"), timeoutMs);
    child.stdout.on("data", (chunk) => {
      outBytes += chunk.length;
      if (outBytes > MAX_STDOUT_BYTES) kill("stdout-too-big");
      else out.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      if (err.length < 4000) err += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, stdout: "", error: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        ok: code === 0 && !killedFor,
        stdout: Buffer.concat(out).toString("utf8"),
        error: killedFor || err.trim().split("\n").at(-1) || `exit ${code}`,
      });
    });
  });
}

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

function youtubeId(parsed) {
  if (parsed.hostname === "youtu.be") return parsed.pathname.slice(1).split("/")[0];
  const short = parsed.pathname.match(/^\/(?:shorts|live|embed)\/([^/]+)/);
  return short ? short[1] : parsed.searchParams.get("v");
}

// Only these shapes ever reach yt-dlp. `certain` = the link is a video by
// definition, so a failed download is worth telling the user about; the others
// (/p/, tweets) are often plain pictures or text.
function toSocialVideoSource(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password) return null;
  const host = parsed.hostname.replace(/^(?:www|m|mobile)\./, "");
  const p = parsed.pathname;

  if (host === "instagram.com") {
    parsed.hash = "";
    const url = canonicalizeInstagramPostUrl(parsed.toString())?.split("?")[0];
    return url ? { url, certain: url.includes("/reel/") } : null;
  }
  if (host === "youtube.com" || host === "youtu.be") {
    const id = youtubeId(parsed);
    return YOUTUBE_ID.test(id || "")
      ? { url: `https://www.youtube.com/watch?v=${id}`, certain: true }
      : null;
  }
  if (host === "facebook.com") {
    if (
      /^\/(?:reel\/\d+|share\/[rv]\/[\w-]+)\/?$/.test(p) ||
      /^\/[\w.-]+\/videos\/(?:[^/]+\/)?\d+\/?$/.test(p)
    ) {
      return { url: `https://www.facebook.com${p}`, certain: true };
    }
    const id = p.startsWith("/watch") ? parsed.searchParams.get("v") : null;
    return /^\d+$/.test(id || "")
      ? { url: `https://www.facebook.com/watch/?v=${id}`, certain: true }
      : null;
  }
  if (host === "b23.tv") {
    return /^\/\w+\/?$/.test(p) ? { url: `https://b23.tv${p}`, certain: true } : null;
  }
  if (host === "bilibili.com") {
    const id = p.match(/^\/video\/((?:BV|av)\w+)/)?.[1];
    return id ? { url: `https://www.bilibili.com/video/${id}/`, certain: true } : null;
  }
  if (host === "x.com" || host === "twitter.com") {
    const match = p.match(/^\/(\w+)\/status\/(\d+)/);
    return match
      ? { url: `https://x.com/${match[1]}/status/${match[2]}`, certain: false }
      : null;
  }
  return null;
}

// Facebook share links and b23.tv only redirect; yt-dlp would need the generic
// extractor for that hop. Follow it here, and only onto a shape we accept.
async function resolveShareLink(url) {
  if (!/^https:\/\/(?:www\.facebook\.com\/share\/|b23\.tv\/)/.test(url)) return url;
  try {
    const response = await fetch(url, {
      redirect: "manual",
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(8000),
    });
    await response.body?.cancel();
    const target = response.headers.get("location");
    return (target && toSocialVideoSource(new URL(target, url).toString())?.url) || url;
  } catch (error) {
    console.log(`[social-video] share link unresolved ${url}: ${error.message}`);
    return url;
  }
}

function cachePath(key, suffix) {
  const hash = crypto.createHash("sha256").update(key).digest("hex").slice(0, 32);
  return path.join(VIDEO_CACHE_DIR, `${hash}${suffix}`);
}

// Scratch space inside the cache, so a run killed halfway is swept with it.
async function makeWorkDir() {
  await fsp.mkdir(VIDEO_CACHE_DIR, { recursive: true, mode: 0o700 });
  return fsp.mkdtemp(path.join(VIDEO_CACHE_DIR, "work-"));
}

// Drops expired files, then the oldest ones until under the size cap. Also
// sweeps leftovers of killed runs. Called before each download and hourly
// (data-retention.js): the privacy policy promises the copies don't linger.
async function pruneVideoCache(now = Date.now()) {
  let names;
  try {
    names = await fsp.readdir(VIDEO_CACHE_DIR);
  } catch {
    return;
  }
  const files = [];
  for (const name of names) {
    const isWork = name.startsWith("work-");
    if (!isWork && !/^[0-9a-f]{32}\./.test(name)) continue; // only ever delete our own files
    const file = path.join(VIDEO_CACHE_DIR, name);
    const stat = await fsp.stat(file).catch(() => null);
    if (isWork) {
      if (stat && now - stat.mtimeMs > VIDEO_CACHE_TTL_MS) {
        await fsp.rm(file, { recursive: true, force: true }).catch(() => {});
      }
      continue;
    }
    if (stat?.isFile()) files.push({ file, size: stat.size, at: stat.mtimeMs });
  }
  files.sort((a, b) => b.at - a.at);
  let total = 0;
  for (const { file, size, at } of files) {
    total += size;
    if (now - at > VIDEO_CACHE_TTL_MS || total > VIDEO_CACHE_MAX_BYTES) {
      await fsp.rm(file, { force: true }).catch(() => {});
    }
  }
}

async function readCachedJson(key, suffix) {
  const file = cachePath(key, suffix);
  try {
    const stat = await fsp.stat(file);
    if (Date.now() - stat.mtimeMs > VIDEO_CACHE_TTL_MS) return null;
    return JSON.parse(await fsp.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

async function writeCachedJson(key, suffix, value) {
  await fsp.mkdir(VIDEO_CACHE_DIR, { recursive: true, mode: 0o700 });
  const file = cachePath(key, suffix);
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  await fsp.writeFile(temp, JSON.stringify(value));
  await fsp.rename(temp, file);
}

function pickMeta(info) {
  return {
    title: info.title || null,
    description: info.description || null,
    uploader: info.uploader || info.channel || null,
    handle: info.channel || null,
    duration: Number(info.duration) || null,
  };
}

function classifyFailure(error) {
  if (/timeout|timed out/i.test(error)) return "timeout";
  if (/login|private|sign in|cookies|(?:not|isn.t) available|unavailable|removed/i.test(error)) {
    return "unavailable";
  }
  return "failed";
}

async function download(url, run) {
  await fsp.mkdir(VIDEO_CACHE_DIR, { recursive: true, mode: 0o700 });
  await pruneVideoCache();
  const file = cachePath(url, ".mp4");
  const result = await run(
    YT_DLP_PATH,
    [
      "--ignore-config",
      // Without the generic extractor an unexpected redirect can't turn this
      // into "download any URL".
      "--ies", "all,-generic",
      "--js-runtimes", `node:${process.execPath}`,
      "--quiet", "--no-warnings", "--no-progress",
      "--no-playlist", "--playlist-items", "1:2",
      "--print-json", "--no-simulate",
      "--force-overwrites", "--no-part", "--no-mtime",
      "--socket-timeout", "10",
      "--max-filesize", String(MAX_DOWNLOAD_BYTES),
      "--match-filters", `!is_live & duration<=?${MAX_VIDEO_SECONDS}`,
      // H.264 + AAC at up to 720p: the combination every Discord client plays.
      // `b` first because Instagram's ready-made mp4 is exactly that, while its
      // separate streams are VP9.
      "-S", "res:720,vcodec:h264,acodec:aac",
      "-f", "b[height>=?480]/bv*+ba/b",
      "--merge-output-format", "mp4",
      "-o", file,
      "--", url,
    ],
    { timeoutMs: DOWNLOAD_TIMEOUT_MS },
  );

  const drop = async (reason, detail) => {
    await fsp.rm(file, { force: true }).catch(() => {});
    console.log(
      `[social-video] ${reason} ${url}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
    );
    return { ok: false, reason };
  };
  if (!result.ok) return drop(classifyFailure(result.error), result.error);
  const lines = result.stdout.split("\n").filter(Boolean);
  if (lines.length === 0) return drop("too-long");
  const info = JSON.parse(lines[0]);
  // A carousel: showing one clip would hide the other slides.
  if (lines.length > 1 || info.playlist_id) return drop("multiple");
  const stat = await fsp.stat(file).catch(() => null);
  if (!stat?.size) return drop("too-big");

  const meta = pickMeta(info);
  await writeCachedJson(url, ".json", meta);
  return { ok: true, file, meta, bytes: stat.size };
}

let active = 0;
const pending = new Map();

// { ok, file, meta, bytes } or { ok: false, reason }. `url` must come from
// toSocialVideoSource. Two people posting the same reel share one download.
async function fetchSocialVideo(url, { run = runCommand } = {}) {
  if (pending.has(url)) return pending.get(url);
  if (active >= MAX_CONCURRENT) {
    console.log(`[social-video] busy ${url}`);
    return { ok: false, reason: "busy" };
  }
  active += 1;
  const job = (async () => {
    const meta = await readCachedJson(url, ".json");
    const file = cachePath(url, ".mp4");
    const stat = meta ? await fsp.stat(file).catch(() => null) : null;
    if (stat?.size) return { ok: true, file, meta, bytes: stat.size, cached: true };
    return download(url, run);
  })()
    .catch((error) => {
      console.warn(`[social-video] failed ${url}: ${error.message}`);
      return { ok: false, reason: "failed" };
    })
    .finally(() => {
      active -= 1;
      pending.delete(url);
    });
  pending.set(url, job);
  return job;
}

async function probeMedia(file, { run = runCommand } = {}) {
  const result = await run(
    "ffprobe",
    ["-v", "error", "-show_entries", "stream=codec_type:format=duration", "-of", "json", file],
    { timeoutMs: 10_000 },
  );
  if (!result.ok) return null;
  try {
    const data = JSON.parse(result.stdout);
    const types = (data.streams || []).map((s) => s.codec_type);
    return {
      duration: Number(data.format?.duration) || 0,
      hasVideo: types.includes("video"),
      hasAudio: types.includes("audio"),
    };
  } catch {
    return null;
  }
}

// Video bitrate that makes `duration` seconds land safely under `maxBytes`, or
// null when that would look too bad to post.
function shrinkBitrateKbps(duration, maxBytes) {
  if (!(duration > 0)) return null;
  const total = (maxBytes * 8 * 0.92) / 1000 / duration;
  const video = Math.floor(total - SHRINK_AUDIO_KBPS);
  return video >= MIN_SHRINK_VIDEO_KBPS ? Math.min(video, 2500) : null;
}

// The video as an uploadable buffer no larger than maxBytes; re-encoded only
// when the original is over. Null when it can't be made to fit.
async function readVideoWithin(file, maxBytes, { run = runCommand } = {}) {
  const { size } = await fsp.stat(file);
  if (size <= maxBytes) return fsp.readFile(file);
  const media = await probeMedia(file, { run });
  const kbps = shrinkBitrateKbps(media?.duration, maxBytes);
  if (!kbps) {
    console.log(`[social-video] cannot fit ${size}B into ${maxBytes}B`);
    return null;
  }
  const dir = await makeWorkDir();
  try {
    const out = path.join(dir, "out.mp4");
    const started = Date.now();
    // Short side: a low budget looks better smaller than as blocky 720p.
    const side = kbps < 700 ? 540 : 720;
    const result = await run(
      "ffmpeg",
      [
        "-v", "error", "-nostdin", "-y", "-threads", "6", "-i", file,
        "-vf", `scale=w='trunc(min(iw,${side}*max(1,iw/ih))/2)*2':h=-2`,
        "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-threads", "6",
        "-b:v", `${kbps}k`, "-maxrate", `${kbps}k`, "-bufsize", `${kbps * 2}k`,
        "-c:a", "aac", "-b:a", `${SHRINK_AUDIO_KBPS}k`,
        "-movflags", "+faststart", out,
      ],
      { timeoutMs: SHRINK_TIMEOUT_MS },
    );
    if (!result.ok) {
      console.warn(`[social-video] shrink failed: ${result.error}`);
      return null;
    }
    const buffer = await fsp.readFile(out);
    console.log(
      `[social-video] shrunk ${size}→${buffer.length}B video=${kbps}k ms=${Date.now() - started}`,
    );
    return buffer.length <= maxBytes ? buffer : null;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

module.exports = {
  runCommand,
  toSocialVideoSource,
  resolveShareLink,
  makeWorkDir,
  readCachedJson,
  writeCachedJson,
  pruneVideoCache,
  fetchSocialVideo,
  probeMedia,
  shrinkBitrateKbps,
  readVideoWithin,
};
