// Standalone PNG renderer. The caller keeps the existing preview on failure.
const { withBrowserContext, closeBrowserPool } = require("./browser-pool");
const sharp = require("sharp");
const { readCapped } = require("./video");
const {
  THREADS_TEXT_CARD_TIMEOUT_MS: CARD_TIMEOUT_MS,
  THREADS_TEXT_CARD_MAX_CONCURRENT: MAX_CARDS,
} = require("./config");

const layouts = {
  desktop680: { width: 680, font: 15.5, scale: 2, padding: 23, avatar: 38, gap: 13 },
  mobile400: { width: 400, font: 17, scale: 3.4, padding: 14, avatar: 36, gap: 10 },
};
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_PIXELS = 16_000_000;
// Outside this range a photo (a long screenshot, a panorama) would shrink the
// whole card until neither it nor the text is readable. Those stay separate.
const PHOTO_RATIO = { min: 0.7, max: 2.5 };
const PHOTO_TIMEOUT_MS = 2000;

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

async function downloadRaster(source, signal, width, height) {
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
    return {
      src: "data:image/webp;base64," + data.toString("base64"), width: info.width, height: info.height,
    };
  }
  throw new Error("Too many Threads image redirects");
}

async function downloadImage(source, signal) {
  return (await downloadRaster(source, signal, 160, 160)).src;
}

// The photo drawn inside a single-photo card, or null when the caller should
// show it in its own gallery instead.
async function loadPhoto(source) {
  try {
    const photo = await downloadRaster(source, AbortSignal.timeout(PHOTO_TIMEOUT_MS), 1200, 1700);
    const ratio = photo.width / photo.height;
    return ratio >= PHOTO_RATIO.min && ratio <= PHOTO_RATIO.max ? photo : null;
  } catch (error) {
    console.log(`[threads-card] photo kept separate: ${error?.message || "unknown"}`);
    return null;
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

const paths = [
  "M12 21C10 19.8 2 14.4 2 8.3C2 2.5 9 1.1 12 6C15 1.1 22 2.5 22 8.3C22 14.4 14 19.8 12 21Z",
  "M20.4 16.3A9.3 9.3 0 1 0 16.2 20.4L21.5 21.5Z",
  "M2 9C5 2 15.5 1.5 20 8M2 4V9H7M22 15C19 22 8.5 22.5 4 16M22 20V15H17",
  "M3 4.8Q2.3 1.8 5.2 3.1L21 10.7Q23.3 12 21 13.3L5.2 20.9Q2.3 22.2 3 19.2L5 12Z M5 12H17",
];

function interactions(post) {
  const counts = [post.likeCount, post.replyCount, post.repostCount, post.shareCount];
  return `<div class="stats">${paths.map((path, index) =>
    `<span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"
      stroke-linejoin="round" stroke-linecap="round"><path d="${path}"/></svg>${formatCount(counts[index])}</span>`,
  ).join("")}</div>`;
}

const verifiedIcon = `<svg class="verified" viewBox="0 0 24 24">
  <path fill="#0095f6" d="M12 0l3 2 3.6-.3 1.5 3.2 3 2-.6 3.6L24 14l-2.6 2.5-.9 3.5-3.5.8-2.6 2.6-3.4-1.3-3.5.7-2-3-3.3-1.4.1-3.6L0 12l2-3-.3-3.6 3.2-1.5L7 1l3.5.6Z"/>
  <path stroke="white" fill="none" stroke-width="2.3" d="m6.7 12 3.5 3.5 7-7"/>
</svg>`;

function postHtml(post, assets, nowSec, { quoted = false, photo = null } = {}) {
  const avatar = assets.get(post.avatarUrl);
  const initial = Array.from(post.author || "")[0] || "";
  const face = `<div class="avatar">${avatar ? `<img src="${avatar}">` : escapeText(initial)}</div>`;
  const quote = !quoted && post.quotedPost ? postHtml(post.quotedPost, assets, nowSec, { quoted: true }) : "";
  const body = `<header>${quoted ? face : ""}<strong>${escapeText(post.author)}</strong>
    ${post.verified === true ? verifiedIcon : ""}<time>${formatTime(post.takenAt, nowSec)}</time></header>
    ${post.text ? `<div class="text" dir="auto">${escapeText(post.text)}</div>` : ""}
    ${photo ? `<img class="photo" style="aspect-ratio:${photo.width}/${photo.height}" src="${photo.src}">` : ""}
    ${quote}${interactions(post)}`;
  return quoted ? `<aside>${body}</aside>` : `<div class="rail">${face}</div><section>${body}</section>`;
}

function documentHtml(rows, assets, nowSec, layout, photo) {
  const { width, font, padding, avatar, gap } = layout;
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
    <style>
      * { box-sizing:border-box }
      body { margin:0; width:${width}px; color:#f3f5f7;
        font:${font}px/1.48 system-ui,"Noto Sans CJK TC","Noto Sans CJK SC","Noto Sans CJK JP","Noto Color Emoji",sans-serif }
      main { background:#101010; border:1px solid #262626; border-radius:16px;
        padding:14px ${padding}px 17px }
      article, .skip { display:grid; grid-template-columns:${avatar}px minmax(0,1fr); gap:${gap}px }
      article:not(:last-child) { padding-bottom:19px }
      .rail { position:relative }
      article:not(:last-child) .rail::after { content:""; position:absolute; width:2px;
        left:calc(50% - 1px); top:${avatar + 11}px; bottom:-9px; background:#36383a; border-radius:1px }
      .skip { align-items:center; color:#999; font-size:14px; margin:0 0 13px }
      .skip::before { content:""; justify-self:center; height:19px; border-left:2px dashed #666 }
      .avatar { width:${avatar}px; height:${avatar}px; border:1px solid #333; border-radius:50%; overflow:hidden; flex:none;
        background:#303030; display:grid; place-items:center; font-weight:600; margin-top:1px }
      img { display:block; width:100%; height:100%; object-fit:cover }
      .photo { height:auto; margin-top:11px; border:1px solid #2b2b2b; border-radius:11px }
      header { display:flex; align-items:center; gap:6px; line-height:1.35 }
      strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:700 }
      .verified { width:1em; height:1em; flex:none; margin-left:-2px }
      time { color:#888; font-size:.97em; flex:none }
      .text { margin-top:3px; white-space:pre-wrap; overflow-wrap:anywhere; display:-webkit-box;
        -webkit-box-orient:vertical; -webkit-line-clamp:12; overflow:hidden }
      article:not(:last-child) .text { -webkit-line-clamp:5 }
      aside { margin-top:12px; padding:15px ${width === 400 ? 13 : 16}px 14px;
        border:1px solid #323232; background:#101010; border-radius:11px }
      aside .avatar { width:24px; height:24px; font-size:13px; margin:0 2px 0 0 }
      aside .text { margin-top:4px; -webkit-line-clamp:5 }
      .stats { display:flex; align-items:center; gap:${width === 400 ? 17 : 23}px;
        margin-top:14px; color:#c9c9c9; font-size:14px; line-height:1.2; flex-wrap:wrap; row-gap:4px }
      .stats span { display:flex; align-items:center; gap:5px }
      .stats svg { width:21px; height:21px }
      .compact article:not(:last-child) .text, .compact aside .text { -webkit-line-clamp:3 }
    </style></head><body><main>${rows.map(({ post, optional, skipped, missingRoot }, index) =>
      `<article class="${optional ? "parent" : missingRoot ? "missing-root" : ""}" data-skipped="${skipped === null ? "unknown" : skipped || 0}">${postHtml(post, assets, nowSec, { photo: index === rows.length - 1 ? photo : null })}</article>`,
    ).join("")}</main></body></html>`;
}

let active = 0;
const closeThreadsCardBrowser = closeBrowserPool;

async function captureCard(context, html, width) {
  await context.route("**/*", (route) => route.abort());
  const page = await context.newPage();
  await page.setContent(html);
  const height = await page.evaluate(async (maxHeight) => {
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
    const textHeight = () => main.offsetHeight - (main.querySelector(".photo")?.offsetHeight || 0);
    // Measure with the gap row in flow before deciding if the parent fits.
    if (parent && textHeight() > maxHeight) {
      parent.remove();
      showGap(skipped + 1);
    }
    if (textHeight() > maxHeight) main.classList.add("compact");
    return Math.ceil(main.getBoundingClientRect().height);
  }, width * 1.6);
  return page.screenshot({
    type: "png", omitBackground: true, clip: { x: 0, y: 0, width, height }, fullPage: true,
  });
}

const waiters = new Set();

function acquireSlot(signal) {
  if (active < MAX_CARDS) {
    active++;
    return true;
  }
  // Bound queued requests as well as live browser contexts.
  if (waiters.size >= MAX_CARDS * 2) return false;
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
}

function releaseSlot() {
  const next = waiters.values().next().value;
  if (next) return next(); // Hand off the existing slot.
  active--;
}

async function renderCard(metadata, { preset, nowSec, signal, photo }) {
  const layout = layouts[preset];
  const rows = selectPosts(metadata);
  const assets = await loadAvatars(rows, signal);
  const png = await withBrowserContext({
    viewport: { width: layout.width, height: 800 }, deviceScaleFactor: layout.scale,
    serviceWorkers: "block", offline: true, javaScriptEnabled: false,
  }, context => captureCard(context, documentHtml(rows, assets, nowSec, layout, photo), layout.width), { signal });
  // A photo makes the PNG several times larger than the same card as WebP.
  return photo ? sharp(png).webp({ quality: 93 }).toBuffer() : png;
}

// Queue time, avatar downloads, browser startup, decode and capture share one
// budget. Even if a renderer ignores cancellation, its late PNG is discarded.
async function renderThreadsCard(metadata, {
  preset = "mobile400", nowSec = Math.floor(Date.now() / 1000),
  render = renderCard, timeoutMs = CARD_TIMEOUT_MS, photo = null,
} = {}) {
  const deadline = performance.now() + timeoutMs;
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let admitted = false;
  try {
    admitted = await acquireSlot(signal);
    if (!admitted || signal.aborted || performance.now() >= deadline) return null;
    const aborted = new Promise(resolve => {
      signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    const png = await Promise.race([render(metadata, { preset, nowSec, signal, deadline, photo }), aborted]);
    return performance.now() < deadline && Buffer.isBuffer(png) && png.length ? png : null;
  } catch (error) {
    if (!signal.aborted) console.warn(`[threads-card] render failed: ${error?.name || "unknown"}`);
    return null;
  } finally {
    clearTimeout(timer);
    controller.abort();
    if (admitted) releaseSlot();
  }
}

module.exports = {
  renderThreadsCard, closeThreadsCardBrowser, formatCount, formatTime, selectPosts, downloadImage, loadAvatars, loadPhoto,
};
