// Only match text AFTER selecting a guild/channel and participants by exact ID.
const { toTraditional } = require("../traditional");

function normalizeSearch(text) {
  return toTraditional(String(text ?? "").normalize("NFKC").toLowerCase()).text;
}

// Strip recall framing so 「記得我上次說的…」 does not match every old question.
function searchTerms(query) {
  const raw = normalizeSearch(query).replace(/<[@#][!&]?\d+>/g, " ")
    // Keep 「拉麵店」 and 「集合」 intact, without the trailing 叫/在
    // or an interrogative prefix. Keep a bare 那家店 as a subject.
    .replace(/叫(?:什麼|甚麼|啥)(?:名字|名稱)?|(?<!約)在哪(?:[裡里邊兒]|(?=[?。!\s,]|$))|(?:幾點|什麼時候)(?=集合|碰面|聚餐|見面)/gu, " ")
    .replace(/共同事件|共同行程|幫忙查|幫忙找|你還記得|記不記得|(?<!不)喜歡|怎麼|什麼事|還有|這件事|那件事|對話紀錄|聊了|說了|講了|(?<!約)哪裡|哪個|你記得|還記得|記得|記住|我們|之前|上次|上回|以前|剛才|昨天|最近|那[家間](?!店)|那次|那個|這個|這裡|本頻道|頻道|伺服器|整群|群組|大家|群裡|提過|提到|說過|說的|聊過|聊的|講過|什麼|哪些|印象|對話|記憶|關於|有沒有|能不能|幫我|找一下|回想一下|回憶一下|回想|回憶|跟西寶|西寶|[你我他她呢嗎啊的]/gu, " ");
  return [...new Set(raw.match(/[a-z0-9]{2,32}|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{2,32}/gu) || [])].slice(0, 8);
}

// Bounded substring edit distance. Allow one typo on longer words only.
// Each cell compares the current query prefix with a suffix ending here.
function nearSubstring(word, text) {
  // One edit leaves at least one of two disjoint halves intact.
  const mid = word.length >> 1;
  if (!text.includes(word.slice(0, mid)) && !text.includes(word.slice(mid))) return -1;
  const row = Array.from({ length: word.length + 1 }, (_, i) => i);
  for (let offset = 0; offset < text.length; offset++) {
    const ch = text[offset];
    let diagonal = 0;
    for (let i = 1; i <= word.length; i++) {
      const above = row[i];
      row[i] = Math.min(above + 1, row[i - 1] + 1, diagonal + Number(word[i - 1] !== ch));
      diagonal = above;
    }
    if (row[word.length] <= 1) return Math.max(0, offset + 1 - word.length);
  }
  return -1;
}

function matchText(terms, normalized) {
  let score = 0;
  let best = 0;
  let offset = 0;
  for (const word of terms) {
    let index = normalized.indexOf(word);
    let weight = 4;
    if (index < 0 && word.length >= 4 && !/^\d+$/.test(word)) {
      index = nearSubstring(word, normalized);
      weight = 2;
    }
    if (index < 0) continue;
    const points = word.length * weight;
    score += points;
    if (points > best) {
      best = points;
      offset = index;
    }
  }
  return { score, offset };
}

module.exports = { normalizeSearch, searchTerms, matchText };
