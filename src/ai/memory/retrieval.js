const { getDatabase, statement } = require("../../storage/database");
const { hasSearch } = require("../../storage/search");
const prefs = require("../../memory-preferences");
const { confirmedAliases } = require("../../user-profile-store");
const { normalizeSearch, matchText, searchTerms } = require("../memory-search");
const { tokens, concepts, matchConcepts, stripSender } = require("./concepts");

// Only read profiles with indexed evidence. Revalidate speakers as well as
// owners, including re-enabled users whose older evidence is out of bounds.
function aliasTerms(guild, terms) {
  if (!guild) return [];
  const owners = new Map();
  const rows = statement(`SELECT a.user_id, a.alias_index, a.speaker_id,
      json_extract(a.body,'$.at') at, json_extract(u.body,'$.name') name,
      json_extract(u.body,'$.aliases['||a.alias_index||'].alias') alias,
      json_extract(u.body,'$.aliases['||a.alias_index||'].lastSeenAt') lastSeenAt,
      json_extract(u.body,'$.aliasDenials') denials
    FROM alias_evidence a JOIN user_profiles u USING(guild_id,user_id)
    WHERE a.guild_id=?`).all(guild);
  for (const row of rows) {
    if (!row.alias || !row.name || !prefs.allowed(guild, row.user_id, row.at) ||
        !prefs.allowed(guild, row.speaker_id, row.at)) continue;
    if (!owners.has(row.user_id)) owners.set(row.user_id, {
      name: row.name, aliases: [], aliasDenials: JSON.parse(row.denials || "[]"),
    });
    const entry = owners.get(row.user_id);
    const alias = entry.aliases[row.alias_index] ??= { alias: row.alias, lastSeenAt: row.lastSeenAt, evidence: [] };
    alias.evidence.push({ speakerId: row.speaker_id });
  }
  const extra = new Set();
  for (const entry of owners.values()) {
    const aliases = confirmedAliases(entry, Date.now(), Infinity);
    if (!aliases.length) continue;
    const names = [entry.name, ...aliases].map(normalizeSearch);
    if (names.some(name => terms.some(t => t.includes(name)))) {
      for (const name of names) if (name.length >= 2 && !terms.includes(name)) extra.add(name);
    }
  }
  return [...extra].slice(0, 12);
}

// The caller has already checked channel, scope, consent and expiration.
// Bind only the IDs of eligible pairs. Never take a global top-K then filter.
function bm25(pairs, words) {
  if (!words.length) return new Map();
  const ids = pairs.map(pair => pair[2]).filter(Number.isInteger);
  if (!ids.length || !hasSearch(getDatabase())) return new Map();
  const query = words.slice(0, 96).map(word => '"' + word + '"').join(" OR ");
  const rows = statement(`SELECT rowid, bm25(search_fts) AS rank FROM search_fts
    WHERE search_fts MATCH ? AND rowid IN (SELECT value FROM json_each(?))`).all(query, JSON.stringify(ids));
  return new Map(rows.map(r => [r.rowid, -r.rank]));
}

function negative(text) {
  return /不想|不愛|不喜歡|不吃|不去|沒有|沒去|沒買|拒絕|討厭|取消|不要|不是/.test(text);
}

function scoreText(text, terms, aliases, words, tags) {
  const plain = normalizeSearch(text);
  const match = matchText(terms, plain);
  const exact = terms.some(t => plain.includes(t));
  if (exact) return { ...match, score: 50 + match.score, exact };
  if (match.score) return { ...match, score: 24 + match.score };
  const alias = aliases.find(name => plain.includes(name));
  if (alias) return { offset: plain.indexOf(alias), score: 22 };
  const shared = words.filter(word => plain.includes(word));
  const concept = matchConcepts(plain, tags);
  const partial = shared.length >= 2 && shared.length >= words.length * 0.45;
  const score = Math.min(3, concept.count) * 6 + (partial ? 8 : 0);
  return { offset: concept.count ? concept.offset : shared.length ? plain.indexOf(shared[0]) : 0, score };
}

function rankPairs(pairs, terms, guildId, rewrites = []) {
  if (!pairs.length) return [];
  if (!terms.length) return pairs.map(([user, reply]) => ({
    user, reply, body: stripSender(user.content), question: { offset: 0 }, answer: { offset: 0 },
  }));
  const aliases = aliasTerms(guildId, terms);
  const words = [...new Set(terms.flatMap(tokens))];
  const tags = concepts(terms.join(" "));
  const rewriteTags = concepts(rewrites.join(" "));
  const negated = negative(terms.join(""));
  const ranks = bm25(pairs, [...new Set([...tags, ...words, ...[...aliases, ...rewrites].flatMap(tokens)])]);
  const candidates = [];
  for (const [user, reply, id] of pairs) {
    const body = stripSender(user.content);
    const question = scoreText(body, terms, aliases, words, tags);
    const answer = scoreText(reply.content, terms, aliases, words, tags);
    let score = question.score * 1.5 + answer.score;
    if (!score && rewrites.length) {
      const alt = scoreText(body + "\n" + reply.content, rewrites, [], [], rewriteTags);
      if (alt.score) {
        if (alt.offset < body.length) question.offset = alt.offset;
        else answer.offset = alt.offset - body.length - 1;
        score = Math.min(12, alt.score);
      }
    }
    if (!score) continue;
    if (negated !== negative(body)) score *= 0.2;
    const rank = ranks.get(id) || 0;
    score += 4 * rank / (1 + rank);
    candidates.push({ user, reply, body, score, question, answer, approximate: !question.exact && !answer.exact });
  }
  return candidates.sort((a, b) => b.score - a.score);
}

// A rewriter sees only normalized words from this request. Even a provider
// which ignores cancellation cannot stall chat. Never turn empty output into
// a request for "all recent history".
async function expandQuery(terms, rewrite, timeoutMs = 1200) {
  const controller = new AbortController();
  let timer;
  try {
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve([]); }, timeoutMs);
    });
    const result = await Promise.race([rewrite(terms.join(" "), controller.signal), timeout]);
    if (!Array.isArray(result)) return [];
    return result.filter(s => typeof s === "string" && s.length <= 32)
      .slice(0, 3).flatMap(s => searchTerms(s).slice(0, 1)).filter(s => !terms.includes(s));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { rankPairs, expandQuery };
