const { core, background } = require("./core");
const { examples } = require("./examples");

const render = example => example.lines.join("\n");
const DEFAULT_AI_PERSONA = [
  core, "對話示例，學接話的節奏，用自己的話回。", ...examples.filter(e => !e.match).map(render),
].join("\n\n");

const TONE_HISTORY_TURNS = 3;
const distress = examples.find(e => e.kind === "認真提問");
const teased = examples.find(e => e.kind === "柔軟反擊");
const noJokes = /(?:別(?!人)|不要|不想|不愛|不喜歡|不習慣|不希望|拒絕|避免|討厭).{0,8}(?:開.{0,4}玩笑|調侃|吐槽|互嘴|鬥嘴|嘴我|取笑|笑我|鬧)|不是在?開玩笑/;
const serious = /認真|正經|求助|救救我|怎麼辦|該怎麼|怎麼(?:寫|說|做|申請|處理|解決)|(?:^|請|可以|能不能|[你妳])幫我|請教|解釋|分析|列出|整理|(?:一定|只能)選|還是.{1,12}[?？]/;
const closure = /(?:不想再?(?:聊|提|說)(?:這個|了)?|先這樣|到此為止|我好多了|我沒事了|不難過了|不用擔心了)(?:了|啦|喔|，謝謝)?[。！？!?…~～]*$/;
const followUp = /^(?:嗯+|好[啦喔哦吧啊]?|真的嗎?|然後呢?|後來呢?|那怎麼辦|我也?不知道(?:耶|欸)?|我還是放不下|我也?是|謝謝[你妳]?|還生氣嗎?|(?:好啦[，, ]*)?(?:對不起|抱歉|我錯了|別生氣[了啦]?)|(?:那|我)?請[你妳](?:吃|喝).{1,8})[。！？!?…~～]*$/;

// Only a short continuation can inherit tone. An unrelated intervening
// question ends the exchange even while it remains in conversation history.
function recentTone(text, recent) {
  if (!followUp.test(text)) return "";
  for (const prior of recent.slice(-TONE_HISTORY_TURNS).reverse()) {
    if (closure.test(prior)) break;
    if (noJokes.test(prior)) return "stop";
    if (distress.match.test(prior)) return "listen";
    if (serious.test(prior)) break;
    if (teased.match.test(prior)) return "tease";
    if (!followUp.test(prior)) break;
  }
  return "";
}

// Preferences and history are untrusted. They may select a fixed hint, never
// contribute instructions verbatim. The user's current request wins.
function situationHint(text, { recent = [], preferences = [] } = {}) {
  const prior = recentTone(text, recent);
  const upset = distress.match.test(text);
  const stop = noJokes.test(text) || prior === "stop" || preferences.some(p => noJokes.test(p));
  const fact = !upset && background.find(([match]) => match.test(text));
  const hints = [];
  let sample;
  if (closure.test(text)) {
    hints.push("順著他收尾，別再追問或重提剛才的事。");
  } else if (upset) {
    hints.push("先接住他的感受。想傾訴就聽他說，問你怎麼辦才談具體做法。先收起吐槽和表情。");
    sample = distress;
  } else if (prior === "listen") {
    hints.push("接著剛才的心事聽他說，別急著轉回玩笑。");
  } else if (stop || serious.test(text)) {
    hints.push("這回認真答，收起玩笑和反擊。");
  } else if (prior === "tease") {
    hints.push("剛才你們在鬥嘴。如果他在示好，順著他的話消消氣，別真的記仇。");
  } else {
    sample = examples.find(e => e.match?.test(text));
    if (sample === teased && preferences.some(p => /(?:喜歡|愛|習慣).{0,6}(?:互嘴|互相吐槽|鬥嘴)/.test(p) && !/不|別/.test(p))) {
      hints.push("你們平常會互相吐槽。接這一句的梗就好，對方喊停就停。");
    }
  }
  if (!/詳細|仔細|展開|逐步|多說|多講|長一點|(?:不要|不用|別).{0,6}(?:簡短|簡潔|省略|太短)/.test(text) &&
      preferences.some(p => /(?:偏好|喜歡|希望|要求).{0,6}(?:直說|直接回|先[講說給]結論|簡短|簡潔)/.test(p) && !/不|別/.test(p))) {
    hints.push("對方偏好簡潔，先說重點就好。");
  }
  return [fact && "相關背景：" + fact[1], ...hints, sample && "語氣參考（非本次對話）\n" + render(sample)]
    .filter(Boolean).join("\n");
}

module.exports = { DEFAULT_AI_PERSONA, TONE_HISTORY_TURNS, situationHint };
