const { sanitizeName } = require("../../utils");

function mentionName(message, id, fallback = "群友") {
  const member = message.mentions?.members?.get?.(id);
  const user = message.mentions?.users?.get?.(id) || member?.user;
  return sanitizeName(member?.displayName || user?.globalName || user?.displayName || user?.username || fallback)
    .replaceAll("@", "＠") || "群友";
}

// Keep names in the prompt, but never let a nickname trigger a command,
// skill, or memory search. Scope and identity still use Discord's raw IDs.
function mentionText(message, client = message.client) {
  const role = message.guild?.members?.me?.roles?.botRole?.id;
  const render = names => (message.content || "").replace(/<@([!&]?)(\d+)>/g, (token, prefix, id) => {
    if (prefix === "&") return id === role ? "" : token;
    if (id === client?.user?.id) return "";
    return names ? `@${mentionName(message, id)}` : "";
  }).normalize("NFC").trim();
  return { text: render(true), intentText: render(false) };
}

// Keep automatic actions narrow. In particular, never draw when someone
// is declining a draw, quoting one or asking how the weights work.
function fortuneIntent(text) {
  const t = text.normalize("NFKC").replace(/\s+/g, "");
  if (!/抽籤|運勢/.test(t)) return null;
  const odds = /機率|概率|配率|權重|幾趴|百分比|怎麼算/;
  if (odds.test(t)) {
    if (/故事|遊戲|轉蛋|不想知道|不要告訴/.test(t)) return null;
    // 「我今天運勢很差，錄取的機率高嗎？」 asks about a different subject.
    const clauses = t.split(/[,。!;?]/).filter(Boolean);
    const question = clauses.at(-1) || "";
    if (!odds.test(question)) return null;
    if (!/抽籤|運勢/.test(question) && !/^(?:我)?(?:只是?)?(?:想|請)?(?:知道|問|看)(?:一下)?(?:機率|概率|權重|百分比)/.test(question)) return null;
    return /(?:多少|怎麼算|幾趴|如何|有多高|機率|概率|權重|百分比)(?:分配|計算|表|呢|嗎|啊|呀|啦|喔|~)*$/.test(question)
      ? "odds" : null;
  }
  if (/(?:不要|別|不用|不想|不需要|拒絕|取消|不准).{0,10}(?:抽籤|運勢)/.test(t)) return null;
  const [before, after, more] = t.split(/抽籤|運勢/);
  if (more != null || t.length > 48) return null;
  const lead = /^(?:西寶,?)?(?:拜託|麻煩|可不可以|可以|能不能|請)?[你妳]?(?:我?(?:想要?|要|再|來))?(?:幫|替|給)?(?:我|他|她)?(?:抽|看|查|算|測)?(?:一[下次個]|看|個)?(?:今[天日])?的?$/;
  const tail = /^(?:如何|怎麼樣|好嗎|好不好|一下|一次|看看|,?(?:麻煩|拜託)[你妳]?)?[嗎吧呢喔囉啦呀啊~!?,。]*$/;
  return lead.test(before) && tail.test(after) ? "draw" : null;
}

// Match the entire utterance. A question or even a few extra words may
// change "早安" into a serious request.
function smallTalk(text) {
  const t = text.normalize("NFKC").trim().replace(/[~!。…]+$/, "");
  if (/^(?:好[的喔哦啦]|收到|了解|懂了|知道了|謝謝[你妳啦]?|感謝|多謝|哈{2,}|笑死[我了]*|ok|thanks?|thank you|thx|lol|ありがとう|了解です)$/i.test(t)) return "ack";
  if (/^(?:早[安啊呀]?|午安|晚安|嗨+|哈囉|你好|[掰拜]{2}|再見|辛苦了|hi|hello|good (?:morning|night)|bye|おはよう|おやすみ)[啊呀喔啦]?$/i.test(t)) return "greeting";
  return null;
}

module.exports = { mentionName, mentionText, fortuneIntent, smallTalk };
