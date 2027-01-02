function trimDescription(text, limit) {
  if (!text || text.length <= limit) {
    return text;
  }
  return `${text.slice(0, limit - 1).trimEnd()}…`;
}

// Escape external text before adding our own Discord quoting/author marks.
// Break mass mentions and auto-links even when a fallback is a TextDisplay.
function escapeDiscordText(text) {
  if (!text) return text;
  return text.replace(/\r\n?/g, "\n")
    .replace(/https?:(?=\/\/)/gi, "$&\u200b")
    .replace(/@(?=everyone|here|[!&]?\d+)/gi, "@\u200b")
    .replace(/[\\`*_~|<>\[\]()#]/g, "\\$&")
    .replace(/^([ \t]*)([-+])(?=\s)/gm, "$1\\$2")
    .replace(/^([ \t]*\d+)\.(?=\s)/gm, "$1\\.");
}

function pickRandom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;
const COLLAPSE_SPACES_RE = / {2,}/g;
const NAME_MAX_LEN = 50;

function sanitizeName(raw) {
  if (!raw || typeof raw !== "string") return "未知";
  return raw
    .replace(CONTROL_CHARS_RE, " ")
    .replace(/</g, "＜")
    .replace(/>/g, "＞")
    .replace(/"/g, "＂")
    .replace(COLLAPSE_SPACES_RE, " ")
    .trim()
    .slice(0, NAME_MAX_LEN);
}

// Reactions people actually added. 西寶 pre-seeds some herself (story-quiz
// A–D options), and Discord counts her own reaction in `count` — without this
// the recap reads her seeds as votes / popularity.
function humanReactionCount(reaction) {
  const count = reaction?.count || 0;
  return Math.max(0, count - (reaction?.me ? 1 : 0));
}

module.exports = { escapeDiscordText, trimDescription, pickRandom, sanitizeName, humanReactionCount };
