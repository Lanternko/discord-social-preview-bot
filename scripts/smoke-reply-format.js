// Pure, offline checks at the last step before Discord delivery.
const assert = require("node:assert/strict");
const { fitReplyText } = require("../src/ai/chat/reply-format");
const { resolveCustomEmojis } = require("../src/ai/emoji-resolver");
const { extractSticker } = require("../src/ai/sticker-resolver");
const { extractReactions } = require("../src/ai/reaction-resolver");

const casual = "蛤\n等等\n\n你認真的喔？";
assert.equal(fitReplyText(casual, casual.length), casual);
assert.equal(fitReplyText(" \n\t"), "");
assert.equal(fitReplyText(null), "");
assert.equal(fitReplyText("這段文字", 0), "");
assert.equal(fitReplyText("這段文字", 1), "…");
assert.equal(fitReplyText("字".repeat(3000), 5000), "字".repeat(1999) + "…");
assert.equal(fitReplyText("今天沒下雨。明天大概也不會吧", 8), "今天沒下雨。…");
assert.equal(fitReplyText("おはよう\n元気ですか？", 6), "おはよう…");
assert.equal(fitReplyText("Another good morning", 15), "Another good…");

for (const part of [
  "𠮷", "e\u0301", "🧑🏽‍🚀", "🇯🇵", "*️⃣", "か\u3099", "\\*",
  "<:Pepe_OK:1234567890123456789>", "<a:smile:12345678>", "<@!123456789>", "<t:123456789:R>",
  ":Pepe_OK:", "[貼圖:微笑]", "［sticker：微笑］", "【反應：👍】", "[react:Pepe_OK]",
  "https://example.org/page?x=1", "<https://example.org/watch>", "[來源](https://example.org/a_(b))",
  "https://zh.wikipedia.org/wiki/臺灣", "https://例子.台灣/說明", "https://example.org/find?q=中文",
]) {
  const input = "前" + part + " 後面文字";
  for (let limit = 2; limit <= part.length + 1; limit++) {
    assert.equal(fitReplyText(input, limit), "前…", part + " at " + limit);
  }
  const fit = fitReplyText(input, part.length + 3);
  assert.ok(fit.startsWith("前" + part) && fit.isWellFormed(), part);
}

// The URL and the following Chinese sentence often have no whitespace
// between them. Keep the complete address AND the text that still fits.
for (const prefix of [
  "到https://platform.deepseek.com申請金鑰",
  "詳見https://example.com/help/login查看說明",
  "請見https://example.com/guide?lang=zh-TW&x=1操作步驟",
  "參考https://example.com/docs#item完整設定",
  "連結：https://example.com，",
  "https://example.com。",
  "詳見https://example.com:8443/guide?lang=zh-TW&x=1，",
  "可讀https://zh.wikipedia.org/wiki/臺灣、",
  "參考**https://example.com**，",
]) {
  const input = prefix + "說明".repeat(200);
  assert.equal(fitReplyText(input, 300), input.slice(0, 299) + "…", prefix);
}
assert.equal(fitReplyText("到https://platform.deepseek.com申請金鑰", 12), "到…");

const nested = "注意 ||**這裡是劇情** 還有後續的內容|| 謝謝";
for (let limit = 1; limit <= nested.length; limit++) {
  const fit = fitReplyText(nested, limit);
  assert.ok(fit.length <= limit);
  assert.equal((fit.match(/\|\|/g) || []).length % 2, 0, fit);
  assert.equal((fit.match(/\*\*/g) || []).length % 2, 0, fit);
  if (fit.includes("劇")) assert.match(fit, /\|\|.+劇.+\|\|/);
}
assert.match(fitReplyText("||" + "字".repeat(300) + "||", 300), /^\|\|字+…\|\|$/);
assert.match(fitReplyText("```js\nconst x = a || b;\nconsole.log(x);\n```", 28), /\n```$/);
assert.equal(fitReplyText("**https://example.org** 後面很長的句子", 27), "**https://example.org**…");
assert.equal(fitReplyText("* 一二三四五六", 6), "* 一二三…");
assert.equal(fitReplyText("||**粗體*斜體*** 秘密|| 其他內容", 19), "||**粗體*斜體*** 秘密||…");

// Regression: cutting raw marker text at 300 leaked "[貼圖:…". Expansion of
// one custom emoji can also put a 1,999-character draft over Discord's cap.
const raw = "文".repeat(295) + "[貼圖:微笑][反應:👍]";
assert.equal(fitReplyText("好啊[貼圖:微"), "好啊");
assert.equal(fitReplyText("知道了【反應："), "知道了");
assert.equal(fitReplyText("長".repeat(292) + "[貼圖:微笑啵啵啵啵啵", 300), "長".repeat(292));
assert.equal(fitReplyText("我有一張貼圖：河豚"), "我有一張貼圖：河豚");
const parsed = extractReactions(raw, new Map());
const reply = extractSticker(parsed.text, new Map([["微笑", { id: "1" }]]));
assert.equal(parsed.reactions.length, 1);
assert.equal(reply.sticker.id, "1");
assert.equal(fitReplyText(reply.text, 300), "文".repeat(295));
const draft = "文".repeat(1989) + " :Pepe_OK:";
const expanded = resolveCustomEmojis(draft, new Map([["Pepe_OK", { id: "1234567890123456789" }]]));
assert.equal(draft.length, 1999);
assert.ok(expanded.length > 2000);
assert.equal(fitReplyText(expanded), "文".repeat(1989) + "…");
console.log("Reply length, graphemes, control markers, links and Discord formatting passed.");
