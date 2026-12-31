// Measure Discord content after expanding custom emoji and removing control
// markers. Keep graphemes intact while counting Discord's UTF-16 units.
const graphemes = new Intl.Segmenter("zh-Hant", { granularity: "grapheme" });
const token = new RegExp([
  /\\[\\`*_~|[\]()<>]/.source,
  /<(?:(?:a?:[^\s:<>]+:|[@#][!&]?)\d+|t:\d+(?::\w)?|https?:\/\/[^\s<>]+)>|:\w+:/.source,
  /[[［【]\s*(?:貼圖|贴图|反應|反应|sticker|react(?:ion)?)\s*[:：][^\]］】\n]*[\]］】]/.source,
  /!?\[[^\[\]\n]*\]\((?:[^()\n]|\([^()\n]*\))*\)/.source,
  // Chinese prose can follow an ASCII URL without a space. Keep a Han
  // path or query value that starts after a separator (e.g. /臺灣, ?q=中文).
  /https?:\/\/[\w.~:/?#@!$&'()*+,;=%-]*[\w~-](?=\p{Script=Han})/.source,
  /https?:\/\/[^\s<>`|，。！？、；：「」『』（）【】《》〈〉…]+/.source,
  /(`+|\|\||~~|\*{1,3}|_{1,2})/.source,
].join("|"), "iyu");

function fitReplyText(text, limit = 2000) {
  // A provider can itself hit its token limit in the middle of a control
  // marker. The normal resolvers only recognise complete bracket pairs.
  const body = typeof text === "string" ? text
    .replace(/[[［【][ \t]*(?:貼圖|贴图|反應|反应|sticker|react(?:ion)?)[ \t]*[:：][^\]］】\n]{0,64}\s*$/iu, "")
    .trim().toWellFormed() : "";
  const budget = Math.min(2000, Math.floor(limit));
  if (!body || !(budget > 0)) return "";
  if (body.length <= budget) return body;

  let end = 0;
  let sentence, word, last;
  const marks = [];
  let closing = "";
  for (const { segment, index } of graphemes.segment(body)) {
    if (index < end) continue;
    token.lastIndex = index;
    const match = segment.length === 1 ? token.exec(body) : null;
    const part = match?.[0] ?? segment;
    const url = /^https?:/i.test(part);
    end = index + part.length;
    // A bare URL may be directly followed by the enclosing emphasis marks.
    if (url) {
      for (const mark of marks.toReversed()) {
        if (!body.startsWith(mark, end - mark.length)) break;
        end -= mark.length;
      }
    }
    if (end >= budget) break;

    // Reserve the closing delimiters before accepting a cut. Pipes and
    // emphasis within code are literal. A bare list bullet is also literal.
    const mark = match?.[1];
    if (mark) {
      const top = marks.at(-1);
      const close = mark.startsWith("```") ? "\n" + mark : mark;
      const emphasis = !/\s/.test(body[end]) &&
        !(/^[*_]$/.test(mark) && /\w/.test(body[index - 1] || ""));
      if (top === mark) {
        marks.pop();
        closing = closing.slice(close.length);
      } else if (mark === "***" && marks.slice(-2).join("") === "***") {
        marks.splice(-2);
        closing = closing.slice(3);
      } else if (!top?.startsWith("`") && (mark === "||" || mark.startsWith("`") || emphasis)) {
        marks.push(mark);
        closing = close + closing;
        continue;
      }
    }
    const tail = url ? " …" : "…";
    if (end + tail.length + closing.length > budget) continue;
    if (/^\s+$/.test(part)) {
      if (/\n/.test(part)) sentence = last;
      word = last;
      continue;
    }
    last = { end, tail, closing };
    if (/^[。！？!?]$/.test(part) || (part === "." && /\s/.test(body[end]))) sentence = last;
  }
  if (!last) return "…";
  // Prefer a nearby complete thought or word, without throwing away most of
  // a long, unpunctuated paragraph just to reach the preceding newline.
  const cut = sentence?.end >= Math.max(last.end * 0.8, last.end - 80) ? sentence
    : word?.end >= Math.max(last.end * 0.85, last.end - 24) ? word : last;
  return body.slice(0, cut.end) + cut.tail + cut.closing;
}

module.exports = { fitReplyText };
