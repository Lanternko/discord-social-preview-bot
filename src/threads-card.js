// Standalone PNG renderer. The caller keeps the existing preview on failure.
const { chromium } = require("playwright");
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
const IDLE_MS = 15_000;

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

async function downloadImage(source, signal, avatar = false) {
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
    const size = avatar ? 160 : 1360;
    const image = await decoder.autoOrient()
      .resize(size, size, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 92 }).toBuffer();
    signal.throwIfAborted();
    return "data:image/webp;base64," + image.toString("base64");
  }
  throw new Error("Too many Threads image redirects");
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

async function loadImages(rows, signal) {
  const assets = new Map();
  for (const { post } of rows) {
    for (const item of [post, post.quotedPost].filter(Boolean)) {
      if (item.video || item.videoCount) throw new Error("Keep Threads video preview");
      if (item.avatarUrl && !assets.has(item.avatarUrl)) assets.set(item.avatarUrl, true);
      for (const url of item.images?.slice(0, 4) || []) assets.set(url, false);
    }
  }
  const queue = [...assets];
  async function worker() {
    while (queue.length) {
      signal.throwIfAborted();
      const [url, avatar] = queue.shift();
      try {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(avatar ? 1800 : 3500)]);
        assets.set(url, await downloadImage(url, deadline, avatar));
      } catch (error) {
        if (!avatar || signal.aborted) throw error;
        assets.set(url, null);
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

function postHtml(post, assets, nowSec, quoted = false) {
  const avatar = assets.get(post.avatarUrl);
  const initial = Array.from(post.author || "")[0] || "";
  const face = `<div class="avatar">${avatar ? `<img src="${avatar}">` : escapeText(initial)}</div>`;
  const images = post.images || [];
  const total = Math.max(images.length, post.imageCount || 0);
  const media = images.slice(0, 4).map((url, i) =>
    `<div><img src="${assets.get(url)}">${i === 3 && total > 4 ? `<b>+${total - 4}</b>` : ""}</div>`,
  ).join("");
  const quote = !quoted && post.quotedPost ? postHtml(post.quotedPost, assets, nowSec, true) : "";
  const body = `<header>${quoted ? face : ""}<strong>${escapeText(post.author)}</strong>
    ${post.verified === true ? verifiedIcon : ""}<time>${formatTime(post.takenAt, nowSec)}</time></header>
    ${post.text ? `<div class="text" dir="auto">${escapeText(post.text)}</div>` : ""}
    ${media ? `<div class="media">${media}</div>` : ""}${quote}${interactions(post)}`;
  return quoted ? `<aside>${body}</aside>` : `<div class="rail">${face}</div><section>${body}</section>`;
}

function documentHtml(rows, assets, nowSec, layout) {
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
      .media { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:3px; margin-top:10px;
        border-radius:12px; overflow:hidden }
      .media div { position:relative; height:140px }
      .media div:only-child { grid-column:1/-1; height:auto }
      .media div:only-child img { width:auto; max-width:100%; height:auto; max-height:300px; margin:auto; border-radius:12px; object-fit:contain }
      .compact article:not(:last-child) .text, .compact aside .text { -webkit-line-clamp:3 }
      .compact .media div:not(:only-child) { height:95px }
      .compact .media div:only-child img { max-height:180px }
      .media b { position:absolute; inset:0; display:grid; place-items:center; background:#0008; font-size:1.4em }
    </style></head><body><main>${rows.map(({ post, optional, skipped, missingRoot }) =>
      `<article class="${optional ? "parent" : missingRoot ? "missing-root" : ""}" data-skipped="${skipped === null ? "unknown" : skipped || 0}">${postHtml(post, assets, nowSec)}</article>`,
    ).join("")}</main></body></html>`;
}

let browserPromise;
let idleTimer;
let active = 0;

function browserForCard() {
  clearTimeout(idleTimer);
  if (!browserPromise) {
    const pending = chromium.launch({ timeout: CARD_TIMEOUT_MS }).then((browser) => {
      browser.once("disconnected", () => {
        if (browserPromise === pending) browserPromise = null;
      });
      return browser;
    }).catch((error) => {
      if (browserPromise === pending) browserPromise = null;
      throw error;
    });
    browserPromise = pending;
  }
  return browserPromise;
}

async function closeThreadsCardBrowser() {
  clearTimeout(idleTimer);
  const pending = browserPromise;
  browserPromise = null;
  const browser = await pending;
  await browser?.close();
}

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
    // Measure with the gap row in flow before deciding if the parent fits.
    if (parent && main.offsetHeight > maxHeight) {
      parent.remove();
      showGap(skipped + 1);
    }
    if (main.offsetHeight > maxHeight) main.classList.add("compact");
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
  if (--active === 0 && browserPromise) {
    idleTimer = setTimeout(() => closeThreadsCardBrowser().catch(() => {}), IDLE_MS);
    idleTimer.unref();
  }
}

async function renderPng(metadata, { preset, nowSec, signal }) {
  const layout = layouts[preset];
  const rows = selectPosts(metadata);
  const [browser, assets] = await Promise.all([browserForCard(), loadImages(rows, signal)]);
  signal.throwIfAborted();
  const context = await browser.newContext({
    viewport: { width: layout.width, height: 800 }, deviceScaleFactor: layout.scale,
    serviceWorkers: "block", offline: true, javaScriptEnabled: false,
  });
  // Also close a context whose creation finished after the request expired.
  const close = () => context.close().catch(() => {});
  if (signal.aborted) return close();
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    return await captureCard(context, documentHtml(rows, assets, nowSec, layout), layout.width);
  } finally {
    signal.removeEventListener("abort", close);
    if (!signal.aborted) close();
  }
}

// Queue time, image downloads, browser startup, decode and capture share one
// budget. Even if a renderer ignores cancellation, its late PNG is discarded.
async function renderThreadsCard(metadata, {
  preset = "mobile400", nowSec = Math.floor(Date.now() / 1000),
  render = renderPng, timeoutMs = CARD_TIMEOUT_MS,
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
    const png = await Promise.race([render(metadata, { preset, nowSec, signal, deadline }), aborted]);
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
  renderThreadsCard, closeThreadsCardBrowser, formatCount, formatTime, selectPosts, downloadImage,
};
