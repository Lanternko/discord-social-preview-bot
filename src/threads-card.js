// Standalone PNG renderer. The caller keeps the existing preview on failure.
const { withBrowserContext, closeBrowserPool } = require("./browser-pool");
const sharp = require("sharp");
const { readCapped } = require("./video");
const {
  THREADS_TEXT_CARD_TIMEOUT_MS: CARD_TIMEOUT_MS,
  THREADS_TEXT_CARD_MAX_CONCURRENT: MAX_CARDS,
} = require("./config");

// Every card is laid out at one width, so the text has the same size on a phone
// whatever the post holds.
const WIDTH = 400;
const SCALE = 3.4;
// Discord desktop fits a picture into this box. A short card would be stretched
// to the full 600 and a tall one shrunk until its text is unreadable. So the
// short one is saved at CARD_WIDTH, its size on screen, which is softer than the
// large file, hence the sharpening. The tall one has its text cut, see FIT_STEPS.
const DESKTOP = { width: 600, height: 350 };
const CARD_WIDTH = 380;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_PIXELS = 16_000_000;
// 500 keeps the body near 12 px on desktop. A photo already makes its card tall,
// so the text beside it gets less.
const MAX_TEXT_HEIGHT = { plain: 500, photo: 360 };
// Lines kept per post until the card fits. The shared post is cut last.
const FIT_STEPS = [
  { above: 3, quote: 3 },
  { above: 2, quote: 3, bare: true },
  { above: 2, quote: 2, body: 10, bare: true },
  { above: 1, quote: 2, body: 6, bare: true },
  { above: 1, quote: 1, body: 3, bare: true },
  { above: 1, quote: 1, body: 2, bare: true },
  { above: 1, quote: 1, body: 1, bare: true },
  { above: 1, quote: 1, body: 1, bare: true, tight: true },
];
// Outside this range a photo (a long screenshot, a panorama) would shrink the
// whole card until neither it nor the text is readable. Those stay separate.
const PHOTO_RATIO = { min: 0.55, max: 2 };
// Waiting for a slot, downloading and decoding share the first limit. A stalled
// attempt is dropped after the second so that one retry still fits.
const PHOTO_TIMEOUT_MS = 4000;
const PHOTO_ATTEMPT_MS = 2000;
const MAX_PHOTO_DOWNLOADS = 6;

// A queue that hands out at most `max` slots and bounds who may wait for one.
function createSlots(max, maxWaiting) {
  let active = 0;
  const waiters = new Set();
  return {
    acquire(signal) {
      if (signal.aborted) return false;
      if (active < max) {
        active++;
        return true;
      }
      if (waiters.size >= maxWaiting) return false;
      return new Promise((resolve) => {
        const cancel = () => {
          waiters.delete(admit);
          resolve(false);
        };
        function admit() {
          signal.removeEventListener("abort", cancel);
          waiters.delete(admit);
          resolve(true);
        }
        waiters.add(admit);
        signal.addEventListener("abort", cancel, { once: true });
      });
    },
    release() {
      const next = waiters.values().next().value;
      if (next) return next(); // Hand off the existing slot.
      active--;
    },
  };
}

const cardSlots = createSlots(MAX_CARDS, MAX_CARDS * 2);
// Shared by every post being previewed: a decoded photo can take 64 MB.
const photoSlots = createSlots(MAX_PHOTO_DOWNLOADS, 60);

function formatCount(value) {
  if (!Number.isSafeInteger(value) || value <= 0) return "";
  if (value < 10000) return value.toLocaleString("zh-TW");
  return `${Math.floor(value / 1000) / 10} 萬`;
}

function formatTime(takenAt, nowSec) {
  if (!Number.isFinite(takenAt) || takenAt > nowSec) return "";
  const seconds = nowSec - takenAt;
  if (seconds < 60) return "剛剛";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}分鐘`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}小時`;
  return `${Math.floor(seconds / 86400)}天`;
}

function isAllowedImage(url) {
  return url.protocol === "https:" && !url.username && !url.password && !url.port &&
    /^(?:[a-z0-9-]+\.)*(?:cdninstagram\.com|fbcdn\.net)$/i.test(url.hostname);
}

// Reject vector/document formats before handing bytes to a decoder. Re-encoding
// strips metadata and ensures only decoded pixels ever reach the page.
function rasterType(bytes) {
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "jpeg";
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "png";
  if (bytes.toString("latin1", 0, 4) === "RIFF" &&
      bytes.toString("latin1", 8, 12) === "WEBP") return "webp";
  return null;
}

async function downloadRaster(source, signal, width, height, keepOriginal = false) {
  let url = new URL(source);
  for (let hop = 0; hop <= 3; hop++) {
    signal.throwIfAborted();
    if (!isAllowedImage(url)) throw new Error("Disallowed Threads image URL");
    const response = await fetch(url, { signal, redirect: "manual" });
    const location = response.headers.get("location");
    if ([301, 302, 303, 307, 308].includes(response.status) && location) {
      await response.body?.cancel();
      url = new URL(location, url);
      continue;
    }
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > MAX_BYTES) {
      await response.body?.cancel();
      throw new Error("Unavailable or oversized Threads image");
    }
    const bytes = await readCapped(response, MAX_BYTES);
    const type = bytes && rasterType(bytes);
    if (!type) throw new Error("Invalid or oversized Threads image");
    const decoder = sharp(bytes, { limitInputPixels: MAX_PIXELS });
    const meta = await decoder.metadata();
    if (meta.format !== type || meta.pages > 1) throw new Error("Unsupported Threads image");
    signal.throwIfAborted();
    const { data, info } = await decoder.autoOrient()
      .resize(width, height, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 92 }).toBuffer({ resolveWithObject: true });
    signal.throwIfAborted();
    return { data, width: info.width, height: info.height, ...(keepOriginal ? { original: bytes } : {}) };
  }
  throw new Error("Too many Threads image redirects");
}

const dataUrl = (data) => "data:image/webp;base64," + data.toString("base64");

async function downloadImage(source, signal) {
  return dataUrl((await downloadRaster(source, signal, 160, 160)).data);
}

async function downloadPhoto(source, signal, width, height, keepOriginal) {
  if (!await photoSlots.acquire(signal)) throw new Error("No free download slot");
  try {
    const attempt = () => downloadRaster(
      source, AbortSignal.any([signal, AbortSignal.timeout(PHOTO_ATTEMPT_MS)]), width, height, keepOriginal);
    return await attempt().catch((error) => {
      if (signal.aborted) throw error;
      return attempt();
    });
  } finally {
    photoSlots.release();
  }
}

// A post's photos in order, each downloaded once: the card, the album and the
// panorama stitch all work from this result. Threads signs its image links for a
// few days only and Discord does not keep a copy, so a linked photo breaks
// later. A photo that fails twice is null and the caller keeps its link. Only the
// stitch needs the original bytes, which would be up to 45 MiB for an album.
function loadPhotos(sources, { keepOriginal = false } = {}) {
  const signal = AbortSignal.timeout(PHOTO_TIMEOUT_MS);
  return Promise.all(sources.map(async (source) => {
    try {
      return await downloadPhoto(source, signal, 2048, 2048, keepOriginal);
    } catch (error) {
      console.log(`[threads-card] photo stays linked: ${error?.message || "unknown"}`);
      return null;
    }
  }));
}

// A photo as drawn inside the card, or null when it is missing or its shape
// calls for a gallery of its own.
function cardPhoto(photo) {
  const ratio = photo ? photo.width / photo.height : 0;
  return ratio >= PHOTO_RATIO.min && ratio <= PHOTO_RATIO.max
    ? { src: dataUrl(photo.data), width: photo.width, height: photo.height } : null;
}

// A smaller copy for an album that is over the upload limit as a whole.
async function shrinkPhoto(data) {
  try {
    const small = await sharp(data).resize(1080, 1080, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 80 }).toBuffer();
    return small.length < data.length ? small : data;
  } catch {
    return data;
  }
}

function selectPosts(target) {
  const seen = new Set([target.code].filter(Boolean));
  const ancestors = [];
  for (const post of target.ancestors || []) {
    if (post?.code && seen.has(post.code)) continue;
    if (post?.code) seen.add(post.code);
    // Keep an empty node as a gap. Filtering it out would promote the next
    // parent to root or present a disconnected reply as a direct one.
    ancestors.push(post?.author || post?.text || post?.images?.length || post?.quotedPost ? post : null);
  }
  const first = ancestors[0];
  const parent = ancestors.at(-1);
  const hasRoot = first && first.isReply !== true;
  const rows = [];
  if (hasRoot) {
    const skipped = ancestors.includes(null) ? null : Math.max(0, ancestors.length - 2);
    rows.push({ post: first, skipped });
  }
  if (parent && (!hasRoot || parent !== first)) {
    rows.push({ post: parent, optional: Boolean(hasRoot) });
  }
  rows.push({ post: target });
  if (!hasRoot && (ancestors.length || target.isReply)) rows[0].missingRoot = true;
  return rows;
}

async function loadAvatars(rows, signal) {
  const assets = new Map();
  for (const { post } of rows) {
    for (const item of [post, post.quotedPost].filter(Boolean)) {
      if (item.video || item.videoCount) throw new Error("Keep Threads video preview");
      if (item.avatarUrl) assets.set(item.avatarUrl, null);
    }
  }
  const queue = [...assets.keys()];
  async function worker() {
    while (queue.length) {
      signal.throwIfAborted();
      const url = queue.shift();
      try {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(1800)]);
        assets.set(url, await downloadImage(url, deadline));
      } catch (error) {
        if (signal.aborted) throw error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
  return assets;
}

function escapeText(value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

// Like, reply, repost and share, matching the outlines and sizes on threads.com.
const icons = [
  [20, "M16.5 2c-1.666 0-3.278.707-4.5 1.937C10.778 2.707 9.166 2 7.5 2c-4.122 0-7 3.084-7 7.5 0 4.628 4.345 9.962 10.811 13.272a1.507 1.507 0 0 0 1.378 0C19.155 19.462 23.5 14.128 23.5 9.5c0-4.416-2.878-7.5-7-7.5zM12 20.876c-5.692-2.98-9.5-7.53-9.5-11.376 0-3.341 1.963-5.5 5-5.5 2 0 3.75 1.75 4.5 3.5.75-1.75 2.5-3.5 4.5-3.5 3.038 0 5 2.159 5 5.5 0 3.847-3.808 8.396-9.5 11.376z"],
  [20, "M12 3a9 9 0 0 0 0 18c1.414 0 2.75-.325 3.937-.904a1 1 0 0 1 .614-.086l4.206.752-.764-4.17a1 1 0 0 1 .086-.621C20.67 14.774 21 13.427 21 12a9 9 0 0 0-9-9zM1 12C1 5.925 5.925 1 12 1s11 4.925 11 11c0 1.62-.351 3.162-.982 4.549l.966 5.27a1 1 0 0 1-1.16 1.165l-5.312-.95C15.134 22.656 13.606 23 12 23 5.925 23 1 18.075 1 12z"],
  [20, "M4.516 6.999a8.99 8.99 0 0 1 7.483-4 9.002 9.002 0 0 1 8.294 5.498 1 1 0 0 0 1.842-.78A11.002 11.002 0 0 0 11.999 1C8.278 1 4.99 2.848 3 5.674V3a1 1 0 1 0-2 0v5a1 1 0 0 0 1 1h5a1 1 0 0 0 0-2H4.517zM2.396 14.971a1 1 0 0 1 1.31.532A9.002 9.002 0 0 0 12 21 8.99 8.99 0 0 0 19.483 17h-2.484a1 1 0 1 1 0-2h5a1 1 0 0 1 1 1v5a1 1 0 1 1-2 0v-2.675A10.986 10.986 0 0 1 12 23a11.002 11.002 0 0 1-10.135-6.718 1 1 0 0 1 .532-1.31z"],
  [18, "M7.247 1.499C4.183-.187.6 2.643 1.53 6.014L3.182 12 1.53 17.986c-.93 3.37 2.653 6.201 5.717 4.515l13.578-7.468c2.39-1.315 2.39-4.75 0-6.066L7.246 1.5zM3.458 5.482c-.46-1.666 1.311-3.064 2.825-2.231L19.86 10.72c.142.077.263.172.365.28H4.98L3.458 5.482zM4.981 13l-1.523 5.518c-.46 1.665 1.311 3.064 2.825 2.231l13.577-7.468c.142-.078.263-.173.365-.281H4.98z"],
];

function interactions(post) {
  const counts = [post.likeCount, post.replyCount, post.repostCount, post.shareCount];
  return `<div class="stats">${icons.map(([size, path], index) =>
    `<span><svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor" fill-rule="evenodd"><path d="${path}"/></svg>${formatCount(counts[index])}</span>`,
  ).join("")}</div>`;
}

const photoIcon = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"><rect x="3" y="3" width="18" height="18" rx="4"/><circle cx="8.7" cy="8.7" r="1.4"/><path d="m4 17 4.6-4.4 3.6 3.4 3.2-3L21 17.5"/></svg>`;

const verifiedIcon = `<svg class="verified" viewBox="0 0 24 24">
  <path fill="#0095f6" d="M12 0l3 2 3.6-.3 1.5 3.2 3 2-.6 3.6L24 14l-2.6 2.5-.9 3.5-3.5.8-2.6 2.6-3.4-1.3-3.5.7-2-3-3.3-1.4.1-3.6L0 12l2-3-.3-3.6 3.2-1.5L7 1l3.5.6Z"/>
  <path stroke="white" fill="none" stroke-width="2.3" d="m6.7 12 3.5 3.5 7-7"/>
</svg>`;

function postHtml(post, assets, nowSec, { quoted = false, photo = null } = {}) {
  const avatar = assets.get(post.avatarUrl);
  const initial = Array.from(post.author || "")[0] || "";
  const face = `<div class="avatar">${avatar ? `<img src="${avatar}">` : escapeText(initial)}</div>`;
  const quote = !quoted && post.quotedPost ? postHtml(post.quotedPost, assets, nowSec, { quoted: true }) : "";
  // Photos that aren't drawn here are only announced; the album sits below.
  const count = photo ? 0 : post.images?.length || 0;
  const body = `<header>${quoted ? face : ""}<strong>${escapeText(post.author)}</strong>
    ${post.verified === true ? verifiedIcon : ""}<time>${formatTime(post.takenAt, nowSec)}</time></header>
    ${post.text ? `<div class="text" dir="auto">${escapeText(post.text)}</div>` : ""}
    ${photo ? `<img class="photo${post.text ? "" : " bare"}" style="aspect-ratio:${photo.width}/${photo.height}" src="${photo.src}">` : ""}
    ${count ? `<div class="token">${photoIcon}${count} 張圖片</div>` : ""}
    ${quote}${interactions(post)}`;
  return quoted ? `<aside>${body}</aside>` : `<div class="rail">${face}</div><section>${body}</section>`;
}

function documentHtml(rows, assets, nowSec, photo) {
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
    <style>
      * { box-sizing:border-box }
      body { margin:0; width:${WIDTH}px; color:#f3f5f7;
        font:17px/1.48 system-ui,"Noto Sans CJK TC","Noto Sans CJK SC","Noto Sans CJK JP","Noto Color Emoji",sans-serif }
      main { --body:${photo ? 12 : 16}; --above:5; --quote:5; background:#101010; border:1px solid #262626; border-radius:16px;
        padding:14px 14px 17px }
      article, .skip { display:grid; grid-template-columns:36px minmax(0,1fr); gap:10px }
      article:not(:last-child) { padding-bottom:19px }
      .rail { position:relative }
      article:not(:last-child) .rail::after { content:""; position:absolute; width:2px;
        left:calc(50% - 1px); top:47px; bottom:-9px; background:#36383a; border-radius:1px }
      .skip { align-items:center; color:#999; font-size:14px; margin:0 0 13px }
      .skip::before { content:""; justify-self:center; height:19px; border-left:2px dashed #666 }
      .avatar { width:36px; height:36px; border:1px solid #333; border-radius:50%; overflow:hidden; flex:none;
        background:#303030; display:grid; place-items:center; font-weight:600; margin-top:1px }
      img { display:block; width:100%; height:100%; object-fit:cover }
      /* Spans the avatar column too, so a phone shows it at full card width. */
      .photo { width:calc(100% + 46px); height:auto; margin:11px 0 0 -46px; border:1px solid #2b2b2b; border-radius:11px }
      .photo.bare { margin-top:25px }
      .token { display:flex; width:fit-content; align-items:center; gap:6px; margin-top:10px; padding:4px 11px 4px 9px;
        border:1px solid #383838; border-radius:99px; color:#b8b8b8; font-size:14px; line-height:1.4 }
      header { display:flex; align-items:center; gap:6px; line-height:1.35 }
      strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:700 }
      .verified { width:1em; height:1em; flex:none; margin-left:-2px }
      time { color:#888; font-size:.97em; flex:none }
      .text { margin-top:3px; white-space:pre-wrap; overflow-wrap:anywhere; display:-webkit-box;
        -webkit-box-orient:vertical; -webkit-line-clamp:var(--body); overflow:hidden }
      article:not(:last-child) .text { -webkit-line-clamp:var(--above) }
      aside { margin-top:12px; padding:15px 13px 14px;
        border:1px solid #323232; background:#101010; border-radius:11px }
      aside .avatar { width:24px; height:24px; font-size:13px; margin:0 2px 0 0 }
      aside .text, article:not(:last-child) aside .text { margin-top:4px; -webkit-line-clamp:var(--quote) }
      .stats { display:flex; align-items:center; gap:17px;
        margin-top:14px; color:#ccc; font-size:13.5px; line-height:1.2; flex-wrap:wrap; row-gap:4px }
      .stats span { display:flex; align-items:center; gap:5px }
      /* A post without words keeps its quote or photo count, or nothing would be left of it. */
      .bare-context :is(article:not(:last-child), aside) .stats,
      .bare-context article:not(:last-child) .text ~ :is(aside, .token),
      .bare-context aside .text ~ .token,
      .tight article:not(:last-child) .token ~ aside { display:none }
      /* The quote a wordless post above still needs, on one line. */
      .tight article:not(:last-child) aside { display:flex; align-items:center; gap:7px; margin-top:8px; padding:6px 10px }
      .tight article:not(:last-child) aside header { min-width:0; max-width:60%; flex:none }
      .tight article:not(:last-child) aside time { display:none }
      .tight article:not(:last-child) aside .text { min-width:0; flex:1; margin-top:0 }
      .tight article:not(:last-child) aside .token { margin-top:0; padding:0; border:0 }
    </style></head><body><main>${rows.map(({ post, optional, skipped, missingRoot }, index) =>
      `<article class="${optional ? "parent" : missingRoot ? "missing-root" : ""}" data-skipped="${skipped === null ? "unknown" : skipped || 0}">${postHtml(post, assets, nowSec, { photo: index === rows.length - 1 ? photo : null })}</article>`,
    ).join("")}</main></body></html>`;
}

const closeThreadsCardBrowser = closeBrowserPool;

async function captureCard(context, html) {
  await context.route("**/*", (route) => route.abort());
  const page = await context.newPage();
  await page.setContent(html);
  const size = await page.evaluate(async ({ limits, steps }) => {
    await Promise.all([document.fonts.ready, ...Array.from(document.images, (img) => img.decode())]);
    const main = document.querySelector("main");
    const parent = main.querySelector(".parent");
    const first = main.firstElementChild;
    const skipped = Number(first.dataset.skipped);
    const label = document.createElement("div");
    label.className = "skip";
    const showGap = count => {
      label.textContent = Number.isNaN(count) ? "⋯" : `省略 ${count} 則回覆`;
      first.after(label);
    };
    if (first.classList.contains("missing-root")) {
      label.textContent = "⋯";
      first.before(label);
    } else if (skipped || Number.isNaN(skipped)) {
      showGap(skipped);
    }
    // The photo is the point of its card, so it doesn't count against the text.
    const photo = main.querySelector(".photo");
    const maxHeight = photo ? limits.photo : limits.plain;
    const tooTall = () => main.offsetHeight - (photo?.offsetHeight || 0) > maxHeight;
    // Measure with the gap row in flow before deciding if the parent fits.
    if (parent && tooTall()) {
      parent.remove();
      showGap(skipped + 1);
    }
    for (const { bare, tight, ...lines } of steps) {
      if (!tooTall()) break;
      for (const [part, count] of Object.entries(lines)) main.style.setProperty(`--${part}`, count);
      main.classList.toggle("bare-context", Boolean(bare));
      main.classList.toggle("tight", Boolean(tight));
    }
    return { width: main.offsetWidth, height: Math.ceil(main.getBoundingClientRect().height) };
  }, { limits: MAX_TEXT_HEIGHT, steps: FIT_STEPS });
  return page.screenshot({
    type: "png", omitBackground: true, clip: { x: 0, y: 0, ...size }, fullPage: true,
  });
}

// Keep a short card from being stretched on desktop. See CARD_WIDTH.
async function fitDesktop(png) {
  const { width, height } = await sharp(png).metadata();
  if (Math.min(DESKTOP.width, DESKTOP.height * width / height) <= CARD_WIDTH) return png;
  const small = await sharp(png).resize({ width: CARD_WIDTH, kernel: "lanczos3" }).png().toBuffer();
  return sharp(small).sharpen({ sigma: 0.6, m1: 1, m2: 2 }).png().toBuffer();
}

async function renderCard(metadata, { nowSec, signal, photo }) {
  const rows = selectPosts(metadata);
  const assets = await loadAvatars(rows, signal);
  const png = await withBrowserContext({
    viewport: { width: WIDTH, height: 800 }, deviceScaleFactor: SCALE,
    serviceWorkers: "block", offline: true, javaScriptEnabled: false,
  }, context => captureCard(context, documentHtml(rows, assets, nowSec, photo)), { signal });
  // A photo makes the PNG several times larger than the same card as WebP.
  return photo ? sharp(png).webp({ quality: 93 }).toBuffer() : fitDesktop(png);
}

// Queue time, avatar downloads, browser startup, decode and capture share one
// budget. Even if a renderer ignores cancellation, its late PNG is discarded.
async function renderThreadsCard(metadata, {
  nowSec = Math.floor(Date.now() / 1000), render = renderCard, timeoutMs = CARD_TIMEOUT_MS,
  photo = null,
} = {}) {
  const deadline = performance.now() + timeoutMs;
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let admitted = false;
  try {
    admitted = await cardSlots.acquire(signal);
    if (!admitted || signal.aborted || performance.now() >= deadline) return null;
    const aborted = new Promise(resolve => {
      signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    const png = await Promise.race([render(metadata, { nowSec, signal, deadline, photo }), aborted]);
    return performance.now() < deadline && Buffer.isBuffer(png) && png.length ? png : null;
  } catch (error) {
    if (!signal.aborted) console.warn(`[threads-card] render failed: ${error?.name || "unknown"}`);
    return null;
  } finally {
    clearTimeout(timer);
    controller.abort();
    if (admitted) cardSlots.release();
  }
}

module.exports = {
  renderThreadsCard, closeThreadsCardBrowser, formatCount, formatTime, selectPosts, downloadImage, loadAvatars, loadPhotos, cardPhoto, shrinkPhoto, fitDesktop,
};
