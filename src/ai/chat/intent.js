const { normalizeSearch } = require("../memory-search");

// 「上次約幾點」 and 「之前推薦的那家店在哪」 omit a verb like
// 「記得」. Require both a concrete referent and a missing detail in the
// same clause. A past anecdote followed by a new plan isn't a lookup.
function asksForPastDetail(t) {
  return t.split(/[。!?,;\n]/).some(clause => {
    const start = clause.search(/上次|上回|那次|之前|以前|昨天/);
    if (start < 0 || /明天|後天|下次|下回|下週|下星期/.test(clause)) return false;
    const subject = clause.slice(start);
    if (/(?<![大合契租])約|集合|見面|碰面|聚餐|訂位/.test(subject) &&
        /幾點|幾號|哪天|哪一天|星期幾|何時|什麼時候|什麼地方|在哪|哪[裡里邊家間]/.test(subject)) return true;
    return /推薦|介紹|分享|那[家間個本部款首]|店|餐廳/.test(subject) &&
      /叫(?:什麼|甚麼|啥)|什麼名字|在哪|哪[裡里邊家間]|(?:店名|名字|地址)(?:是(?:什麼|甚麼|啥)?|呢)?\s*$/.test(subject);
  });
}

// Separate questions about a person from references to a conversation.
// Neither a past-tense word nor a reminder ("記得帶傘") is a search request.
function wantsRecall(text) {
  if (typeof text !== "string" || !text) return false;
  const t = normalizeSearch(text);
  if (/[你妳]還?記得(?:[我他她]們?)?(?:上次|之前|以前)|記不記得|(?:還?記得|記住)[^。!\n]{0,80}(?:嗎|呢|哪些|多少|什麼|哪一|哪家|誰|怎樣|\?)/.test(t)) return true;
  if (/(?:你|妳)還?(?:認識|了解|瞭解)(?:我|他|她).{0,12}(?:嗎|多少|\?)/.test(t)) return true;
  if (/(?:對|關於)[^。!?\n]{1,20}(?:印象|記憶)|是(?:一個|個)?(?:怎樣|怎麼樣|什麼樣|甚麼樣)的人/.test(t)) return true;

  if (/(?:幫我|請|來|一起)(?:回想|回憶|回顧)|(?:回想|回憶)一下/.test(t)) return true;
  if (/(?:我們|[跟和與][你妳]|(?:這個|本|這)頻道).{0,12}(?:聊|談|討論|說|講|提)(?:過|了)?(?:的|什麼|哪些|哪家|哪間)/.test(t)) return true;
  if (/(?:上次|之前|以前|昨天).{0,12}(?:聊|討論|說|講|提).{0,32}(?:什麼|哪|嗎|\?)/.test(t)) return true;
  if (asksForPastDetail(t)) return true;
  if (/(?:共同事件|共同行程|對話紀錄).{0,20}(?:什麼|哪些|多少|有嗎|\?)|(?:查|看|找|列出|有哪些|回顧).{0,12}(?:共同事件|共同行程|對話紀錄)/.test(t)) return true;
  return /\b(?:do you (?:still )?remember|can you recall|what did we (?:discuss|talk about))\b/.test(t);
}

module.exports = { wantsRecall, detectMemoryRecallIntent: wantsRecall };
