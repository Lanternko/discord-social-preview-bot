// 「講個故事」 skill — natural-language access to the nightly bedtime-story spec.
//
// Without this, asking 西寶 for a story in ordinary chat gets a story written
// by her chat persona: 2-3 sentences, no title, no craft rules. The nightly
// task's spec (## title, 180-420 字, one scene, two real messages woven in) is
// the version we actually tuned — this makes the same spec reachable by asking.
//
// The spec goes in as a personaSuffix (system role) rather than a user turn:
// it is an instruction about HOW to write, same category as the persona, and
// keeping it out of the user turns leaves the group-context block free to be
// exactly what it is — the ingredients.

const {
  buildStoryCraftBlock,
  sanitizeBedtimeTitle,
} = require("../../bedtime-story");
const { buildStoryMaterial } = require("../story-ingredients");
const { getGuildLanguage } = require("../../language-store");

// A story is 180-420 字 plus a title, which does not fit 入門's 180-token /
// 300-char budget — she would be cut off mid-sentence. These are FLOORS, not
// overrides: a tier already allowing more keeps its own limit.
const STORY_MIN_TOKENS = 900;
// A story is the one chat reply that legitimately thinks long: flash spends
// 2000-4000 reasoning tokens on it (~190 tok/s), so the chat timeout cut it off
// mid-thought and the fallback wrote a worse story after the user had already
// waited. The typing indicator covers the wait.
const STORY_CHAT_DEEPSEEK_TIMEOUT_MS = 60000;
const STORY_MIN_REPLY_CHARS = 1200;

// Only gather material from other rooms and enable high reasoning when
// asked to tell a story. Allow a topic between the verb and the noun.
function matchStory(text) {
  if (!text || typeof text !== "string") return false;
  const t = text.normalize("NFKC").trim();
  if (!/故事|\bstor(?:y|ies)\b/i.test(t)) return false;
  if (/^(?:床邊|睡前|晚安|小)?故事(?:來一個|時間)?[!~。]*$|^story(?: please)?[!.]*$/i.test(t)) return true;
  return t.split(/[。!?;\n]|,(?=\s*(?:再|請|幫我|改|來|[講說寫編]個))/).some(part => {
    if (/(?:不要|不用|別再?|不想|不必|不准).{0,10}(?:講|說|寫|編|聽|故事)|\b(?:don't|do not|stop)\b/i.test(part)) return false;
    if (/\b(?:tell|write|make up|continue|want|another)\b.*\bstor(?:y|ies)\b/i.test(part)) return true;
    if (/我(?:想|要|來|可以)[講說寫編].*故事|故事.*給[你妳]聽|(?:昨天|剛剛|之前|上次).{0,8}聽[你妳][講說].*故事/.test(part)) return false;
    if (!part.includes("故事") || /故事的?(?:功能|排程|怎麼設定|是誰|怎麼用|真好|好好笑|很(?:有趣|好笑|好看|好聽))/.test(part)) return false;
    return /(?:[講說寫編](?=\s*(?:一|個|則|段|點|篇|短|長|另|關於|有關|睡前|床邊|晚安|小|故事))|(?:幫我|請[你妳]?|可不可以|能不能)[講說寫編]|續寫|改成|想聽|想看|來[一個則篇點段]|給我[一個則篇段]).*故事/.test(part)
      || /故事.{0,12}(?:給我聽|講一[次遍]|續寫|接著[講說寫]|來一[個則篇段])/.test(part);
  });
}

// The model can still veto an ambiguous request. Require a title and body.
function looksLikeStory(text) {
  if (!text || typeof text !== "string") return false;
  const lines = text.split(/\r?\n/);
  if (lines.length < 3) return false;
  if (lines[1].trim() !== "") return false;
  const first = lines[0].trim();
  if (!first) return false;
  if (/^(#|\*)/.test(first)) return true;
  // An unmarked title: short, and not a sentence.
  return first.length <= 30 && !/[。！？!?,，]/.test(first);
}

function normalizeStoryOutput(text) {
  return looksLikeStory(text) ? sanitizeBedtimeTitle(text) : text;
}

module.exports = {
  id: "story",
  label: "說故事",
  match: matchStory,
  async build({ message } = {}) {
    // Gathered per call, not per message: the fetch only happens once the
    // keyword matched, so ordinary chat never pays for it.
    const extraUserContext = await buildStoryMaterial(message);
    return {
      extraUserContext,
      personaSuffix: buildStoryCraftBlock({
        guildName: message?.guild?.name,
        mode: "chat",
        hasExtraMaterial: Boolean(extraUserContext),
        language: getGuildLanguage(message?.guildId),
      }),
      minTokens: STORY_MIN_TOKENS,
      minReplyChars: STORY_MIN_REPLY_CHARS,
      postProcess: normalizeStoryOutput,
      providerOptions: {
        deadlineMs: STORY_CHAT_DEEPSEEK_TIMEOUT_MS + 30000,
        deepSeek: { timeoutMs: STORY_CHAT_DEEPSEEK_TIMEOUT_MS, reasoningEffort: "high" },
        glm: { reasoningEffort: "high" },
      },
    };
  },
  STORY_MIN_TOKENS,
  STORY_MIN_REPLY_CHARS,
  STORY_CHAT_DEEPSEEK_TIMEOUT_MS,
  looksLikeStory,
  normalizeStoryOutput,
};
