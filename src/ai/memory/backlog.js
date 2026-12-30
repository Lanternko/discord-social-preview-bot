const { listPendingBacklog } = require("../../user-profile-store");
const { EXTRACT_MIN_COUNT, maybeExtractObservations } = require("./user-extractor");

// --- Backlog sweep ---
// Extraction normally piggybacks on the user's OWN next successful AI reply.
// Passively-scooped users (active in channel, rarely @ the bot) never hit
// that trigger, so their pending backlog only ever grows. The sweep drains
// it on a timer instead: a few users per pass, oldest-starved first, and
// only when their backlog has been quiet for a while (not mid-conversation).

const BACKLOG_SWEEP_MAX_USERS = 3;
const BACKLOG_SWEEP_MIN_IDLE_MS = 10 * 60 * 1000;

function selectBacklogUsers(backlog, options = {}) {
  const {
    now = Date.now(),
    maxUsers = BACKLOG_SWEEP_MAX_USERS,
    minIdleMs = BACKLOG_SWEEP_MIN_IDLE_MS,
  } = options;
  return backlog
    .filter((b) => now - (b.lastPendingAt || 0) >= minIdleMs)
    .sort((a, b) => (a.lastExtractedAt || 0) - (b.lastExtractedAt || 0))
    .slice(0, maxUsers);
}

async function sweepPendingBacklog(buildRunChain, options = {}) {
  if (typeof buildRunChain !== "function") return 0;
  const backlog = listPendingBacklog(EXTRACT_MIN_COUNT);
  const picked = selectBacklogUsers(backlog, options);
  let processed = 0;
  for (const item of picked) {
    try {
      const runChain = buildRunChain(item.guildId);
      if (!runChain) continue;
      await maybeExtractObservations(item.guildId, item.userId, item.name, runChain);
      processed++;
    } catch (err) {
      console.warn(
        `[backlog-sweep] guild=${item.guildId} user=${item.userId} error: ${err.message}`,
      );
    }
  }
  if (backlog.length > 0) {
    console.log(
      `[backlog-sweep] backlog=${backlog.length} eligible=${picked.length} processed=${processed}`,
    );
  }
  return processed;
}

module.exports = {
  BACKLOG_SWEEP_MAX_USERS,
  BACKLOG_SWEEP_MIN_IDLE_MS,
  selectBacklogUsers,
  sweepPendingBacklog,
};
