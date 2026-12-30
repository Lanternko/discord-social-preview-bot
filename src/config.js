const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// `uv tool install yt-dlp` puts it here, which cron's PATH does not include.
function defaultYtDlpPath() {
  const local = path.join(os.homedir(), ".local", "bin", "yt-dlp");
  return fs.existsSync(local) ? local : "yt-dlp";
}

function parsePositiveIntEnv(name, defaultValue) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return defaultValue;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.warn(
      `[config] invalid ${name}="${raw}", using default ${defaultValue}`,
    );
    return defaultValue;
  }
  return parsed;
}

// Same as parsePositiveIntEnv but 0 is a valid value (used as "off").
function parseNonNegativeIntEnv(name, defaultValue) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return defaultValue;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    console.warn(
      `[config] invalid ${name}="${raw}", using default ${defaultValue}`,
    );
    return defaultValue;
  }
  return parsed;
}

function parseRateEnv(name, defaultValue) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return defaultValue;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    console.warn(
      `[config] invalid ${name}="${raw}", using default ${defaultValue}`,
    );
    return defaultValue;
  }
  return parsed;
}

function parseCsvEnv(name, defaultValue = []) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return defaultValue;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const DEFAULT_THREADS_VIEWER_HOSTS = ["fzthreads.com", "fixthreads.seria.moe"];
// Ordered by what DISCORD's unfurler gets back, which is not what our host
// sees: oginstagram and instagram7 both serve Discord, but instagram7 now
// answers a photo post with the Instagram logo as og:image, so Discord renders
// a picture-less card — 8/8 sampled posts came back with real media on
// oginstagram (2026-09-20), against 0/5 photo posts on instagram7. Both are
// Discord-side viewers: oginstagram sits behind a Cloudflare challenge for our
// host and instagram7 403s us, so neither can be checked by fetching it here —
// the earlier ordering (instagram7 first, from 2026-08-31 bot.log wins) made
// nearly every photo link take the 5s empty-embed detour to this one.
const DEFAULT_INSTAGRAM_VIEWER_HOSTS = [
  "oginstagram.com",
  "instagram7.com",
  "deinstagram.com",
  // Last resort: 2026-09-30 it was the only viewer whose Discord unfurl played
  // reel DdvF1gjTizh (the other three were down / served a dead og:video), but
  // it unfurled nothing for DdvucJXS1OO — so it backs the others up, not leads.
  "fxig.seria.moe",
];
// Hosts the bot itself fetches for OG recovery once every viewer unfurl came
// back empty. Ordered by what our host gets back: instagram7 has @user +
// caption + likes; deinstagram / fxig only a generic title + cover image.
const INSTAGRAM_OG_RECOVERY_HOSTS = [
  "instagram7.com",
  "deinstagram.com",
  "fxig.seria.moe",
];

function isPlainDnsHostname(value) {
  if (typeof value !== "string") return false;
  const hostname = value.trim().toLowerCase();
  if (
    hostname.length === 0 ||
    hostname.length > 253 ||
    hostname === "localhost" ||
    !hostname.includes(".") ||
    hostname.endsWith(".") ||
    hostname.includes(":") ||
    hostname.includes("/") ||
    hostname.includes("\\") ||
    hostname.includes("@") ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)
  ) {
    return false;
  }
  return hostname
    .split(".")
    .every(
      (label) =>
        label.length > 0 &&
        label.length <= 63 &&
        /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
    );
}

function parseViewerHosts(rawValue, label, maxHosts = 3) {
  const candidates = Array.isArray(rawValue)
    ? rawValue
    : String(rawValue ?? "").split(",");
  const hosts = [];
  const seen = new Set();

  for (const candidate of candidates) {
    const host = String(candidate).trim().toLowerCase();
    if (!host) continue;
    if (!isPlainDnsHostname(host)) {
      throw new Error(
        `[config] invalid ${label} viewer host "${candidate}"; expected a plain public DNS hostname`,
      );
    }
    if (seen.has(host)) continue;
    seen.add(host);
    hosts.push(host);
    if (hosts.length > maxHosts) {
      throw new Error(
        `[config] ${label.toUpperCase()}_VIEWER_HOSTS accepts at most ${maxHosts} hosts`,
      );
    }
  }

  if (hosts.length === 0) {
    throw new Error(`[config] ${label} viewer host list must not be empty`);
  }
  return hosts;
}

function parseThreadsViewerHosts(rawValue) {
  return parseViewerHosts(rawValue, "Threads");
}

function parseInstagramViewerHosts(rawValue) {
  return parseViewerHosts(rawValue, "Instagram", 4);
}

function loadThreadsViewerHosts(env = process.env) {
  if (env.THREADS_VIEWER_HOSTS !== undefined) {
    return parseThreadsViewerHosts(env.THREADS_VIEWER_HOSTS);
  }
  if (
    env.FIXER_THREADS !== undefined ||
    env.FIXER_THREADS_SECONDARY !== undefined
  ) {
    return parseThreadsViewerHosts([
      env.FIXER_THREADS || DEFAULT_THREADS_VIEWER_HOSTS[0],
      env.FIXER_THREADS_SECONDARY || DEFAULT_THREADS_VIEWER_HOSTS[1],
    ]);
  }
  return [...DEFAULT_THREADS_VIEWER_HOSTS];
}

const THREADS_VIEWER_HOSTS = loadThreadsViewerHosts();

function loadInstagramViewerHosts(env = process.env) {
  if (env.INSTAGRAM_VIEWER_HOSTS !== undefined) {
    return parseInstagramViewerHosts(env.INSTAGRAM_VIEWER_HOSTS);
  }
  if (
    env.FIXER_INSTAGRAM !== undefined ||
    env.FIXER_INSTAGRAM_SECONDARY !== undefined
  ) {
    return parseInstagramViewerHosts([
      env.FIXER_INSTAGRAM || DEFAULT_INSTAGRAM_VIEWER_HOSTS[0],
      env.FIXER_INSTAGRAM_SECONDARY || DEFAULT_INSTAGRAM_VIEWER_HOSTS[1],
      DEFAULT_INSTAGRAM_VIEWER_HOSTS[2],
    ]);
  }
  return [...DEFAULT_INSTAGRAM_VIEWER_HOSTS];
}

const INSTAGRAM_VIEWER_HOSTS = loadInstagramViewerHosts();

const { DEFAULT_AI_PERSONA } = require("./ai/persona/builder");

module.exports = {
  parsePositiveIntEnv,
  parseCsvEnv,
  isPlainDnsHostname,
  parseThreadsViewerHosts,
  loadThreadsViewerHosts,
  DEFAULT_THREADS_VIEWER_HOSTS,
  THREADS_VIEWER_HOSTS,
  parseInstagramViewerHosts,
  loadInstagramViewerHosts,
  DEFAULT_INSTAGRAM_VIEWER_HOSTS,
  INSTAGRAM_VIEWER_HOSTS,
  INSTAGRAM_OG_RECOVERY_HOSTS,
  DISCORD_TOKEN: process.env.DISCORD_TOKEN,
  FIXEMBED_BASE_URL:
    process.env.FIXEMBED_BASE_URL || "https://fixembed.app/embed?url=",
  FIXER_TWITTER: process.env.FIXER_TWITTER || "fxtwitter.com",
  // Tried when the primary unfurls into its "post is unavailable" stub
  // (fxtwitter does this intermittently, notably on sensitive posts).
  FIXER_TWITTER_SECONDARY:
    process.env.FIXER_TWITTER_SECONDARY || "vxtwitter.com",
  // Legacy aliases retained for callers and existing deployments. New code
  // should consume THREADS_VIEWER_HOSTS so a third viewer can be configured.
  FIXER_THREADS: THREADS_VIEWER_HOSTS[0],
  FIXER_THREADS_SECONDARY: THREADS_VIEWER_HOSTS[1],
  FIXER_REDDIT: process.env.FIXER_REDDIT || "rxddit.com",
  FIXER_PIXIV: process.env.FIXER_PIXIV || "phixiv.net",
  FIXER_BLUESKY: process.env.FIXER_BLUESKY || "bskx.app",
  FIXER_BILIBILI: process.env.FIXER_BILIBILI || "vxbilibili.com",
  FIXER_FACEBOOK: process.env.FIXER_FACEBOOK || "facebed.com",
  // Optional Bilibili mark shown before the video-preview title, e.g.
  // "<:bilibili:123456789>". Empty = omit the icon (info bar still works).
  BILIBILI_EMOJI: process.env.BILIBILI_EMOJI || "",
  // Legacy aliases retained for existing deployments. New code consumes the
  // ordered INSTAGRAM_VIEWER_HOSTS list.
  FIXER_INSTAGRAM: INSTAGRAM_VIEWER_HOSTS[0],
  FIXER_INSTAGRAM_SECONDARY: INSTAGRAM_VIEWER_HOSTS[1],
  SUPPRESS_ORIGINAL_EMBEDS:
    (process.env.SUPPRESS_ORIGINAL_EMBEDS || "true").toLowerCase() === "true",
  REPLY_MODE: (process.env.REPLY_MODE || "reply").toLowerCase(),
  THREADS_TEXT_CARD_ENABLED:
    (process.env.THREADS_TEXT_CARD_ENABLED || "true").toLowerCase() === "true",
  THREADS_TEXT_CARD_TIMEOUT_MS: parsePositiveIntEnv("THREADS_TEXT_CARD_TIMEOUT_MS", 5000),
  THREADS_TEXT_CARD_MAX_CONCURRENT: parsePositiveIntEnv("THREADS_TEXT_CARD_MAX_CONCURRENT", 2),
  // GraphQL fast path (see src/threads-graphql.js). Off switch is here rather
  // than in the module so a bad doc_id can be worked around from .env alone:
  // Meta rotates doc_id occasionally, and when it does every call errors out and
  // we silently degrade to the (slower, race-prone) Playwright probe.
  THREADS_GRAPHQL_ENABLED:
    (process.env.THREADS_GRAPHQL_ENABLED || "true").toLowerCase() === "true",
  THREADS_GRAPHQL_DOC_ID:
    process.env.THREADS_GRAPHQL_DOC_ID || "7448594591874178",
  THREADS_GRAPHQL_APP_ID:
    process.env.THREADS_GRAPHQL_APP_ID || "238260118697367",
  THREADS_GRAPHQL_LSD:
    process.env.THREADS_GRAPHQL_LSD || "hgmSkqDnLNFckqa7t1vJdn",
  THREADS_GRAPHQL_TIMEOUT_MS: parsePositiveIntEnv(
    "THREADS_GRAPHQL_TIMEOUT_MS",
    6000,
  ),
  BAHA_USER_ID: process.env.BAHA_USER_ID || "",
  BAHA_PASSWORD: process.env.BAHA_PASSWORD || "",
  BAHA_SESSION_TTL_MS: parsePositiveIntEnv(
    "BAHA_SESSION_TTL_MS",
    3 * 24 * 60 * 60 * 1000,
  ),
  BAHA_LOGIN_COOLDOWN_MS: parsePositiveIntEnv(
    "BAHA_LOGIN_COOLDOWN_MS",
    10 * 60 * 1000,
  ),
  BROWSER_POOL_IDLE_MS: parsePositiveIntEnv("BROWSER_POOL_IDLE_MS", 60000),
  BROWSER_POOL_MAX_CONCURRENT: parsePositiveIntEnv("BROWSER_POOL_MAX_CONCURRENT", 4),
  THREADS_PROBE_NODE: process.env.THREADS_PROBE_NODE || process.execPath,
  THREADS_PROBE_SCRIPT:
    process.env.THREADS_PROBE_SCRIPT ||
    path.join(__dirname, "threads-probe.cjs"),
  // goto (<=8s) + meta settle (<=1.5s) + media poll (<=2.5s) + evaluate must fit
  // inside this, or the context is closed and the post falls to the fixer.
  THREADS_PROBE_TIMEOUT_MS: parsePositiveIntEnv(
    "THREADS_PROBE_TIMEOUT_MS",
    15000,
  ),
  THREADS_PROBE_MAX_CONCURRENT: parsePositiveIntEnv(
    "THREADS_PROBE_MAX_CONCURRENT",
    3,
  ),
  // Stop waiting and take the existing fallback when the queue is saturated.
  THREADS_PROBE_QUEUE_TIMEOUT_MS: parsePositiveIntEnv(
    "THREADS_PROBE_QUEUE_TIMEOUT_MS",
    8000,
  ),
  THREADS_METADATA_CACHE_TTL_MS: parsePositiveIntEnv(
    "THREADS_METADATA_CACHE_TTL_MS",
    600000,
  ),
  EMBED_CHECK_DELAY_MS: parsePositiveIntEnv("EMBED_CHECK_DELAY_MS", 5000),
  // X posts Discord already unfurls well (text-only / one image, not R-18) are
  // left to the native embed: the bot waits up to this long for it to appear
  // and only posts its own preview when it doesn't. 0 disables (always post).
  NATIVE_EMBED_WAIT_MS: parseNonNegativeIntEnv("NATIVE_EMBED_WAIT_MS", 4000),
  MULTI_IMAGE_PREVIEW_COUNT: Math.min(
    10,
    parsePositiveIntEnv("MULTI_IMAGE_PREVIEW_COUNT", 3),
  ),
  // --- Video attachment (Threads video / mixed posts) ---
  // A bot-built embed can't hold a playable video; the only way to show one the
  // bot controls is to download the mp4 and re-upload it as a Discord attachment.
  // Guarded so a flood of video links can't overwhelm the host: a HEAD size
  // check before download, a global concurrency cap, and a per-fetch timeout.
  // Posts flagged sensitive (X possibly_sensitive, pixiv xRestrict) get the
  // bot's own card with the images uploaded as spoilered attachments.
  R18_SPOILER_ENABLED:
    (process.env.R18_SPOILER_ENABLED || "true").toLowerCase() === "true",
  // Both X image paths (spoiler card, carousel) share this cap; Twitter
  // allows at most 4 images per post.
  TWEET_MAX_IMAGES: Math.min(4, parsePositiveIntEnv("TWEET_MAX_IMAGES", 4)),
  // pixiv works can run to 100+ pages; the gallery shows the first few and
  // says how many are left.
  PIXIV_MAX_IMAGES: Math.min(10, parsePositiveIntEnv("PIXIV_MAX_IMAGES", 4)),
  // Instagram carousels run to 20 slides; the bot-built gallery shows the
  // first few (Discord's album lays out 4 best) and says how many are left.
  INSTAGRAM_MAX_IMAGES: Math.min(
    10,
    parsePositiveIntEnv("INSTAGRAM_MAX_IMAGES", 4),
  ),
  VIDEO_ATTACHMENT_ENABLED:
    (process.env.VIDEO_ATTACHMENT_ENABLED || "true").toLowerCase() === "true",
  // Empty = every guild may use it (still bounded by the caps below). Set a
  // comma-separated guild-id allowlist to restrict uploads to just those guilds.
  VIDEO_ATTACHMENT_GUILD_IDS: parseCsvEnv("VIDEO_ATTACHMENT_GUILD_IDS"),
  // 0 = auto (use each guild's own Discord upload limit by boost tier). A
  // positive value caps it further (never exceeds the guild's limit).
  VIDEO_ATTACHMENT_MAX_BYTES: parsePositiveIntEnv(
    "VIDEO_ATTACHMENT_MAX_BYTES",
    0,
  ),
  VIDEO_ATTACHMENT_MAX_CONCURRENT: parsePositiveIntEnv(
    "VIDEO_ATTACHMENT_MAX_CONCURRENT",
    2,
  ),
  VIDEO_ATTACHMENT_TIMEOUT_MS: parsePositiveIntEnv(
    "VIDEO_ATTACHMENT_TIMEOUT_MS",
    20000,
  ),
  // Instagram video via yt-dlp (src/social-video.js). A missing binary only
  // means every reel falls back to the viewer chain.
  SOCIAL_VIDEO_ENABLED:
    (process.env.SOCIAL_VIDEO_ENABLED || "true").toLowerCase() === "true",
  YT_DLP_PATH: process.env.YT_DLP_PATH || defaultYtDlpPath(),
  VIDEO_CACHE_DIR:
    process.env.VIDEO_CACHE_DIR || path.join(os.tmpdir(), "xibao-video-cache"),
  VIDEO_CACHE_TTL_MS: parsePositiveIntEnv("VIDEO_CACHE_TTL_MS", 6 * 3600_000),
  VIDEO_CACHE_MAX_BYTES: parsePositiveIntEnv(
    "VIDEO_CACHE_MAX_BYTES",
    2 * 1024 ** 3,
  ),
  // Replying to a video and asking 西寶 about it (src/ai/video-context.js).
  VIDEO_QA_ENABLED:
    (process.env.VIDEO_QA_ENABLED || "true").toLowerCase() === "true",
  VIDEO_QA_MAX_SECONDS: parsePositiveIntEnv("VIDEO_QA_MAX_SECONDS", 600),
  VIDEO_QA_FRAMES: Math.min(16, parsePositiveIntEnv("VIDEO_QA_FRAMES", 8)),
  VIDEO_QA_TRANSCRIBE_MODEL:
    process.env.VIDEO_QA_TRANSCRIBE_MODEL || "whisper-large-v3-turbo",
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  OPENAI_MODEL: process.env.OPENAI_MODEL || "gpt-5.6-luna",
  OPENAI_BASE_URL:
    process.env.OPENAI_BASE_URL || "https://api.openai.com/v1/chat/completions",
  STORY_OPENAI_TIMEOUT_MS: parsePositiveIntEnv(
    "STORY_OPENAI_TIMEOUT_MS",
    45000,
  ),
  // Luna's story layer: OPENAI_REASONING_HEADROOM (768) was sized on chat
  // (reasoning p99 379), but a story prompt is ~5k tokens and Luna with no
  // effort set reasoned straight through the cap — completion == reasoning ==
  // 2668, empty content (2026-11-03 22:30, chain exhausted). Low effort keeps
  // the thinking short; the headroom is the safety net if it doesn't.
  STORY_OPENAI_REASONING_HEADROOM: parsePositiveIntEnv(
    "STORY_OPENAI_REASONING_HEADROOM",
    4096,
  ),
  STORY_OPENAI_REASONING_EFFORT: process.env.STORY_OPENAI_REASONING_EFFORT || "low",
  // Bedtime stories lead with DeepSeek's thinking model: two blind tests
  // (2026-09-25) ranked it the only model with no bad story. It needs ~50 s and
  // a big reasoning budget: runs burned 6180 (→ empty) and 9375 (→ story cut
  // mid-sentence) reasoning tokens, both finish_reason=length. Unused headroom
  // is not billed, so it sits far above that. The story is scheduled, so
  // latency is free; a miss just falls through to flash.
  STORY_DEEPSEEK_MODEL: process.env.STORY_DEEPSEEK_MODEL || "deepseek-v4-pro",
  // Story chain head: flash with thinking on. ~15-25 s, 2-4k reasoning tokens
  // (shares STORY_DEEPSEEK_REASONING_HEADROOM). A miss falls through to v4-pro.
  STORY_FLASH_MODEL: process.env.STORY_FLASH_MODEL || "deepseek-flash",
  STORY_FLASH_TIMEOUT_MS: parsePositiveIntEnv("STORY_FLASH_TIMEOUT_MS", 120000),
  STORY_DEEPSEEK_TIMEOUT_MS: parsePositiveIntEnv(
    "STORY_DEEPSEEK_TIMEOUT_MS",
    240000,
  ),
  STORY_DEEPSEEK_REASONING_HEADROOM: parsePositiveIntEnv(
    "STORY_DEEPSEEK_REASONING_HEADROOM",
    16000,
  ),
  // Display budget floor for a story. The scheduler used to hand stories the
  // guild tier's chat budget — 180 on 入門, which cut flash mid-sentence and
  // left v4-pro nothing after thinking. 150～300 字 fits comfortably in 1500.
  STORY_MAX_TOKENS: parsePositiveIntEnv("STORY_MAX_TOKENS", 1500),
  // How many image-only/image-bearing ingredients get described by the vision
  // model before the story is written (one vision call each).
  STORY_IMAGE_MAX: parsePositiveIntEnv("STORY_IMAGE_MAX", 3),
  // Share of nights the story is followed by a 閱讀測驗 (0 = never, 1 = every
  // night). Every night turns it into homework; ~1/3 keeps it a treat.
  STORY_QUIZ_RATE: parseRateEnv("STORY_QUIZ_RATE", 0.34),
  // gpt-5.6-luna reasons too, and OpenAI counts those hidden tokens against
  // max_completion_tokens — so the same starvation that hit DeepSeek applies
  // here (111 empty finish_reason=length calls, all completion == reasoning).
  // Measured reasoning on successful calls: p50 75, p99 379, max 512.
  OPENAI_REASONING_HEADROOM: parsePositiveIntEnv(
    "OPENAI_REASONING_HEADROOM",
    768,
  ),
  // Unset = the API default (Luna adapts per prompt: ~50 tokens on chit-chat,
  // ~300 on a real question). "high" measured +100~200 tokens, ~$0.0002/reply
  // (2026-09-27); it sharpens explanations, not 西寶's voice.
  OPENAI_REASONING_EFFORT: process.env.OPENAI_REASONING_EFFORT || "",
  // GLM via Vercel AI Gateway (OpenAI-compatible) leads the owner-paid @ chat
  // chain when enabled: it won a 20-case blind replay of real prod chats 11:3
  // over deepseek-flash (2026-09-27; flash leaked 簡體 and broke emoji syntax).
  // Its own short timeout, so a stall hands over to DeepSeek instead of making
  // the user sit through 25 s. Keep effort/headroom independent of Luna.
  GLM_ENABLED: (process.env.GLM_ENABLED || "false").toLowerCase() === "true",
  AI_GATEWAY_API_KEY: process.env.AI_GATEWAY_API_KEY,
  GLM_MODEL: process.env.GLM_MODEL || "zai/glm-5.3-flash",
  GLM_BASE_URL:
    process.env.GLM_BASE_URL || "https://ai-gateway.vercel.sh/v1/chat/completions",
  GLM_TIMEOUT_MS: parsePositiveIntEnv("GLM_TIMEOUT_MS", 12000),
  // Past this with no GLM answer, start the next provider alongside it and
  // take whichever answers first (p50 4 s, p90 9 s; 2026-12-07). 0 = off.
  GLM_HEDGE_MS: parseNonNegativeIntEnv("GLM_HEDGE_MS", 6000),
  GLM_REASONING_EFFORT: process.env.GLM_REASONING_EFFORT ?? "low",
  GLM_REASONING_HEADROOM: parseNonNegativeIntEnv("GLM_REASONING_HEADROOM", 512),
  AI_CHAIN_DEADLINE_MS: parsePositiveIntEnv("AI_CHAIN_DEADLINE_MS", 45000),
  // Gateway hosts to try first for GLM (soft order: the Gateway still fails
  // over to other hosts). 2026-11-09 probe, 6 chat prompts each: relace
  // $0.068/1k replies, gmicloud $0.075, pareto $0.079, zai (official) ~5x;
  // novita leaked a Simplified character. Empty string = Gateway default
  // routing (it picked baseten, ~5x relace).
  GLM_PROVIDER_ORDER: (process.env.GLM_PROVIDER_ORDER ?? "relace,gmicloud,pareto")
    .split(",").map((s) => s.trim()).filter(Boolean),
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  // gemini-2.0-flash is retired ("no longer available", 404). 3.6 over the
  // newer 3.8 on purpose: this is the last-resort layer, where availability
  // beats polish, and 3.8 free-tier returned 503 UNAVAILABLE on 3 of 5 probes
  // while 3.6 went 5/5 (2026-09-06). Google's own 404 body recommends 3.6.
  GEMINI_MODEL: process.env.GEMINI_MODEL || "gemini-3.6-flash",
  // Gemini counts thinking against maxOutputTokens too, and it thinks HARD:
  // measured 673-914 thought tokens for a two-sentence reply. Without this
  // the last-resort layer returns MAX_TOKENS with a half-finished sentence.
  // Unlike Groq, Gemini's free tier limits requests/day rather than output
  // tokens per minute, so a generous ceiling costs nothing.
  GEMINI_REASONING_HEADROOM: parsePositiveIntEnv(
    "GEMINI_REASONING_HEADROOM",
    2048,
  ),
  GROQ_API_KEY: process.env.GROQ_API_KEY,
  // Both Llama entries were decommissioned (404 model_not_found) and nobody
  // noticed for weeks — the chain just fell through to a dead Gemini.
  // qwen3.8-27b is the one model left on this account that answers 繁中 in
  // voice AND emits no hidden reasoning, which matters because Groq's free
  // tier caps *output tokens per minute* at 1000 and counts max_tokens as
  // expected output: a reasoning model here would need headroom that the
  // OTPM limit then rejects outright ("Request too large ... on output
  // tokens"). So this layer stays deliberately single and non-reasoning.
  GROQ_MODELS: (
    process.env.GROQ_MODELS ||
    process.env.GROQ_MODEL ||
    "qwen/qwen3.8-27b"
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  KIMI_API_KEY: process.env.KIMI_API_KEY,
  KIMI_ENABLED: (process.env.KIMI_ENABLED || "true").toLowerCase() === "true",
  // During DeepSeek's peak window its tokens cost double, so the interactive
  // chain puts the flat-rate fallback (luna) first and keeps DeepSeek as the
  // tail. Set false to always lead with DeepSeek regardless of the clock.
  AI_PEAK_PREFER_FALLBACK:
    (process.env.AI_PEAK_PREFER_FALLBACK || "true").toLowerCase() === "true",
  KIMI_MODEL: process.env.KIMI_MODEL || "kimi-k2.6",
  KIMI_BASE_URL:
    process.env.KIMI_BASE_URL || "https://api.moonshot.ai/v1/chat/completions",
  DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
  // 2026-09-21: DeepSeek's /models now lists exactly two ids — `deepseek-flash`
  // (V4.1-Flash) and `deepseek-v4-pro` (V4-Pro-0813). `deepseek-chat`,
  // `deepseek-v4-flash` and the vision `-exp` id are all gone, which is why the
  // free tier and the vision entry had been 404/401-ing. Flash is the newer
  // generation, the only one that takes images, ~4x cheaper, and measured 2-4s
  // against v4-pro's 20.4s average (27% of prod calls blew the 25s timeout).
  DEEPSEEK_MODEL: process.env.DEEPSEEK_MODEL || "deepseek-flash",
  DEEPSEEK_MODEL_FREE: process.env.DEEPSEEK_MODEL_FREE || "deepseek-flash",
  DEEPSEEK_PREMIUM_GUILD_IDS: parseCsvEnv("DEEPSEEK_PREMIUM_GUILD_IDS"),
  // DeepSeek's multimodal endpoint. The experimental `-exp` id from 2026-08-21
  // was retired; vision now rides the normal `deepseek-flash` model (v4-pro is
  // text-only). The id can still change without notice, and when it does the
  // vision entry 404s and the chain silently falls back to the blind text
  // providers — grep `[vision] http 4` / `provider failed
  // label=deepseek:...:vision`. Images bill at up to 384 tokens each.
  DEEPSEEK_VISION_MODEL: process.env.DEEPSEEK_VISION_MODEL || "deepseek-flash",
  VISION_ENABLED:
    (process.env.VISION_ENABLED || "true").toLowerCase() === "true",
  // Each image costs ~384 tokens; four is a full Discord image grid and still
  // under 1.6k tokens of picture per reply.
  VISION_MAX_IMAGES: parsePositiveIntEnv("VISION_MAX_IMAGES", 4),
  VISION_MAX_BYTES: parsePositiveIntEnv("VISION_MAX_BYTES", 8 * 1024 * 1024),
  // Total across all images in one call. DeepSeek's request body ceiling is
  // 48 MiB and base64 inflates by 4/3, so this keeps the worst case (4 × 8 MB)
  // from building a body it will reject.
  VISION_TOTAL_MAX_BYTES: parsePositiveIntEnv(
    "VISION_TOTAL_MAX_BYTES",
    16 * 1024 * 1024,
  ),
  // Downloading the attachment ourselves, NOT handing DeepSeek the CDN link:
  // its fetcher failed on a plain public image URL in testing (2026-09-10), and
  // a Discord CDN link is signed and expiring on top of that.
  VISION_FETCH_TIMEOUT_MS: parsePositiveIntEnv(
    "VISION_FETCH_TIMEOUT_MS",
    10000,
  ),
  // DeepSeek fetches the Discord CDN URL itself before it can answer, so a
  // vision call is structurally slower than the 8 s text budget allows.
  VISION_TIMEOUT_MS: parsePositiveIntEnv("VISION_TIMEOUT_MS", 25000),
  // Luna is the second pair of eyes: when DeepSeek's vision entry fails (a
  // guild's dead key, a timeout) the picture used to reach only blind layers.
  OPENAI_VISION_ENABLED:
    (process.env.OPENAI_VISION_ENABLED || "true").toLowerCase() === "true",
  AI_FREE_DAILY_LIMIT: parsePositiveIntEnv("AI_FREE_DAILY_LIMIT", 20),
  // Fuse on the owner's total bill: owner-paid replies (free + whitelisted
  // guilds) across every guild per Taipei day. Guilds on their own key are
  // not counted and never blocked.
  AI_OWNER_DAILY_LIMIT: parsePositiveIntEnv("AI_OWNER_DAILY_LIMIT", 1500),
  // Every current DeepSeek model (flash included) thinks by default: it spends
  // most of its token budget on
  // hidden reasoning_content before emitting any visible answer. The tier's
  // maxTokens (180 for brief) is a *display* budget and starves the reasoning,
  // so finish_reason=length with empty content. This headroom is added on top of
  // the tier budget for DeepSeek only; visible length is still capped by
  // maxReplyChars / persona sentence limits.
  DEEPSEEK_REASONING_HEADROOM: parsePositiveIntEnv(
    "DEEPSEEK_REASONING_HEADROOM",
    2048,
  ),
  // reasoning_effort for all DeepSeek text chat tiers. Empty = API default.
  DEEPSEEK_CHAT_REASONING_EFFORT: process.env.DEEPSEEK_CHAT_REASONING_EFFORT ?? "low",
  AI_TIMEOUT_MS: parsePositiveIntEnv(
    "AI_TIMEOUT_MS",
    parsePositiveIntEnv("GEMINI_TIMEOUT_MS", 8000),
  ),
  // DeepSeek entries of the @ chat chain only. Flash's ok latency has a long
  // tail (p90 8 s, p99 23 s — the slow ones spend 1500-4750 reasoning tokens at
  // ~190 tok/s), so AI_TIMEOUT_MS (25 s) cut off replies that were nearly done
  // and handed the user to the fallback after already making them wait.
  DEEPSEEK_CHAT_TIMEOUT_MS: parsePositiveIntEnv("DEEPSEEK_CHAT_TIMEOUT_MS", 40000),
  // Daily recaps run ahead of their publish time and may use a longer budget
  // without making interactive @ replies wait. DeepSeek keeps reasoning on,
  // but `high` effort has burned the entire 2948-token budget on hidden
  // thinking (empty finish_reason=length, 2026-08-13..16). Recaps therefore
  // use a larger headroom + a dedicated display budget, then a no-think retry.
  RECAP_KIMI_TIMEOUT_MS: parsePositiveIntEnv("RECAP_KIMI_TIMEOUT_MS", 45000),
  RECAP_DEEPSEEK_TIMEOUT_MS: parsePositiveIntEnv(
    "RECAP_DEEPSEEK_TIMEOUT_MS",
    90000,
  ),
  RECAP_DEEPSEEK_REASONING_HEADROOM: parsePositiveIntEnv(
    "RECAP_DEEPSEEK_REASONING_HEADROOM",
    4096,
  ),
  RECAP_DEEPSEEK_MAX_TOKENS: parsePositiveIntEnv(
    "RECAP_DEEPSEEK_MAX_TOKENS",
    1600,
  ),
  RECAP_GEMINI_TIMEOUT_MS: parsePositiveIntEnv(
    "RECAP_GEMINI_TIMEOUT_MS",
    45000,
  ),
  AI_MEMORY_TTL_MS: parsePositiveIntEnv("AI_MEMORY_TTL_MS", 30 * 60 * 1000),
  AI_MEMORY_CONTEXT_CHARS: parsePositiveIntEnv("AI_MEMORY_CONTEXT_CHARS", 6000),
  AI_MEMORY_QUERY_REWRITE: (process.env.AI_MEMORY_QUERY_REWRITE || "true").toLowerCase() === "true",
  AI_MEMORY_RECALL_LIMIT: parsePositiveIntEnv("AI_MEMORY_RECALL_LIMIT", 3),
  // Privacy retention (docs/privacy-policy.md states these numbers — change
  // the policy text with them).
  AI_TURN_LOG_RETENTION_DAYS: parsePositiveIntEnv("AI_TURN_LOG_RETENTION_DAYS", 90),
  GUILD_DATA_RETENTION_DAYS: parsePositiveIntEnv("GUILD_DATA_RETENTION_DAYS", 30),
  AI_PROVIDER_FORCE: (process.env.AI_PROVIDER || "").toLowerCase(),
  AI_LONG_TERM_MEMORY_ENABLED:
    (process.env.AI_LONG_TERM_MEMORY_ENABLED || "true").toLowerCase() ===
    "true",
  // Nickname learning from all guild chat, not just the lines around an
  // @mention (alias-extractor.js). "false" falls back to reply-time rows only.
  ALIAS_PASSIVE_ENABLED:
    (process.env.ALIAS_PASSIVE_ENABLED || "true").toLowerCase() === "true",
  // Cost gates for alias extraction (both feeds): per-guild spacing and a
  // global per-day ceiling (Taipei day, in-memory — a restart resets it).
  ALIAS_EXTRACT_MIN_INTERVAL_MS: parsePositiveIntEnv("ALIAS_EXTRACT_MIN_INTERVAL_MS", 20 * 60 * 1000),
  ALIAS_EXTRACT_DAILY_MAX: parsePositiveIntEnv("ALIAS_EXTRACT_DAILY_MAX", 150),
  // Per guild, per Taipei day. Busy guilds ran 13-24 batches a day each.
  ALIAS_EXTRACT_GUILD_DAILY_MAX: parsePositiveIntEnv("ALIAS_EXTRACT_GUILD_DAILY_MAX", 6),
  // Each batch that finds nothing doubles that guild's interval, up to this.
  ALIAS_EXTRACT_MAX_INTERVAL_MS: parsePositiveIntEnv("ALIAS_EXTRACT_MAX_INTERVAL_MS", 12 * 60 * 60 * 1000),
  // Shadow gate: ask a decision model "does this batch contain a nickname?"
  // next to every alias batch and log the probability. Nothing is skipped on
  // it yet — the log decides the threshold first. Needs AI_GATEWAY_API_KEY.
  // Jev yes/no gate in front of the memory extractors (aliases, a person's
  // traits, guild topics). enforce = below-threshold batches skip the LLM;
  // shadow = log the verdict only; off = no gate call. Every
  // MEMORY_GATE_AUDIT_EVERY-th skip of each kind still runs (gate=audit) so
  // the logs keep showing what a skip would have lost. 2026-11-09 probe:
  // clear nickname 0.96, subtle 0.25-0.69, no nickname 0.02-0.10.
  MEMORY_GATE_MODE: (process.env.MEMORY_GATE_MODE || "enforce").toLowerCase(),
  MEMORY_GATE_MODEL: process.env.MEMORY_GATE_MODEL || "typesafe-ai/jev",
  MEMORY_GATE_THRESHOLD: Number(process.env.MEMORY_GATE_THRESHOLD ?? 0.15),
  MEMORY_GATE_AUDIT_EVERY: Number(process.env.MEMORY_GATE_AUDIT_EVERY ?? 10),
  DECISIONS_BASE_URL: process.env.DECISIONS_BASE_URL || "https://ai-gateway.vercel.sh/v1",
  DECISIONS_TIMEOUT_MS: parsePositiveIntEnv("DECISIONS_TIMEOUT_MS", 15000),
  // Personal-memory backlog sweep cadence; "0" disables the sweep entirely.
  PROFILE_SWEEP_INTERVAL_MS:
    process.env.PROFILE_SWEEP_INTERVAL_MS === "0"
      ? 0
      : parsePositiveIntEnv("PROFILE_SWEEP_INTERVAL_MS", 60 * 60 * 1000),
  EMOJI_TRUSTED_GUILD_IDS: parseCsvEnv("EMOJI_TRUSTED_GUILD_IDS"),
  // --- 貼圖 / emoji 素材庫 ---
  // Guild stickers + 西寶's own image library. Off = she never posts a sticker
  // (the prompt block disappears too, so she won't try).
  STICKER_REPLY_ENABLED:
    (process.env.STICKER_REPLY_ENABLED || "true").toLowerCase() === "true",
  // Absolute by default: the sticker files are deploy content, and resolving
  // them from cwd would break the same way the data/ stores do in a worktree.
  STICKER_LIBRARY_DIR:
    process.env.STICKER_LIBRARY_DIR ||
    path.join(__dirname, "..", "assets", "stickers"),
  // Well under the 8MB non-boost guild upload cap — a sticker-sized image has
  // no business being bigger, and an oversized file would fail at send time.
  STICKER_LIBRARY_MAX_BYTES: parsePositiveIntEnv(
    "STICKER_LIBRARY_MAX_BYTES",
    2 * 1024 * 1024,
  ),
  // Application-owned emoji (up to 2000 per app, usable in EVERY guild without
  // eating that guild's 50-100 emoji slots). Managed with scripts/app-emoji.js.
  APP_EMOJI_ENABLED:
    (process.env.APP_EMOJI_ENABLED || "true").toLowerCase() === "true",
  // Bot owners (comma-separated user IDs): may 🗑️-delete ANY of 西寶's
  // messages in any guild, bypassing the poster/ManageMessages checks.
  BOT_OWNER_IDS: parseCsvEnv("BOT_OWNER_IDS"),
  AI_PERSONA: process.env.AI_PERSONA || DEFAULT_AI_PERSONA,
  TTS_SERVER_URL: process.env.TTS_SERVER_URL || "http://127.0.0.1:8055",
  TTS_REQUEST_TIMEOUT_MS: parsePositiveIntEnv(
    "TTS_REQUEST_TIMEOUT_MS",
    60 * 1000,
  ),
  TTS_DEFAULT_REF_ID: process.env.TTS_DEFAULT_REF_ID || "xibao",
  VOICE_ENABLED: process.env.VOICE_ENABLED?.toLowerCase() === "true",
  VOICE_MAX_REPLY_CHARS: parsePositiveIntEnv("VOICE_MAX_REPLY_CHARS", 60),
  DEFAULT_AI_PERSONA,
  THREADS_EMBED_COLOR: 0x101010,
  DEDUPE_WINDOW_MS: 60 * 1000,
};
