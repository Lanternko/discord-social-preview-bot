#!/usr/bin/env node
// Offline, one-shot import. It deliberately never loads dotenv or model code.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { parseArgs, isDeepStrictEqual } = require("node:util");
const { DATA_DIR, LEGACY_FILES, getDatabase, statement, withTransaction, closeDatabase } = require("../src/storage/database");
const { hasSearch } = require("../src/storage/search");
const { insertTurns, readPairs, participants, MAX_TURNS } = require("../src/storage/history");
const { readUser, writeUser, insertPending, readGuild, writeGuild, insertContext } = require("../src/storage/profiles");
const { insertProvenance, readProvenance } = require("../src/storage/provenance");

function readLegacy(dir) {
  const data = {};
  let found = 0;
  for (const name of LEGACY_FILES) {
    const filename = path.join(dir, name + ".json");
    let raw;
    try {
      raw = fs.readFileSync(filename, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      data[name] = name === "ai-turn-log" ? { channels: {} } : {};
      continue;
    }
    found++;
    try {
      data[name] = JSON.parse(raw);
      entries(data[name]);
    } catch {
      throw Error("Invalid input file: " + name + ".json");
    }
  }
  if (!found) throw Error("No legacy files found in the data directory");
  return data;
}

function entries(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Expected a legacy record map");
  return Object.entries(value);
}

// Keep verification diagnostics free of message text, profile content and IDs.
function check(actual, expected, section) {
  if (!isDeepStrictEqual(actual, expected)) throw Error("Verification failed: " + section);
}

function importData(data) {
  for (const [guild, users] of entries(data["memory-preferences"])) {
    for (const [id, since] of entries(users)) {
      if (!Number.isSafeInteger(since) || since < 0) throw Error("Invalid memory preference");
      statement("INSERT INTO memory_preferences VALUES (?,?,?)").run(guild, id, since);
    }
  }
  for (const [channel, { guildId, turns }] of entries(data["ai-turn-log"].channels)) {
    if (!Array.isArray(turns) || turns.length > MAX_TURNS || turns.some(t =>
      !["user", "assistant", "event"].includes(t.role) || typeof t.content !== "string")) {
      throw Error("Invalid channel history or turn limit exceeded");
    }
    insertTurns(guildId ?? null, channel, turns);
  }
  for (const [guild, users] of entries(data["user-profiles"])) {
    for (const [id, entry] of entries(users)) {
      writeUser(guild, id, entry, { aliasesChanged: true });
      for (const item of entry.pendingInteractions ?? []) insertPending(guild, id, item);
    }
  }
  for (const [guild, entry] of entries(data["guild-profiles"])) {
    writeGuild(guild, entry);
    for (const item of entry.pendingContexts ?? []) insertContext(guild, item);
  }
  for (const [guild, users] of entries(data.familiarity)) {
    for (const [id, row] of entries(users)) {
      statement("INSERT INTO familiarity VALUES (?,?,?,?)").run(guild, id, row.name, row.count);
    }
  }
  for (const [guild, posts] of entries(data["repost-police"])) {
    statement("INSERT INTO repost_settings VALUES (?,?)").run(guild, Number(posts !== false));
    if (posts === false) continue;
    for (const [key, rows] of entries(posts)) {
      for (const row of rows) {
        statement("INSERT INTO repost_sightings VALUES (?,?,?,?,?,?)").run(guild, key, row.m, row.c, row.u, row.t);
      }
    }
  }
  for (const [id, entry] of entries(data["message-provenance"])) insertProvenance(id, entry);
}

const tables = ["memory_preferences", "exchanges", "exchange_members", "channel_events", "user_profiles",
  "pending_interactions", "pending_sources", "alias_evidence", "guild_profiles", "pending_contexts", "familiarity",
  "repost_settings", "repost_sightings", "provenance", "provenance_sources", "provenance_authors"];

function counts() {
  return Object.fromEntries(tables.map(table => [table, statement(`SELECT count(*) n FROM ${table}`).get().n]));
}

function verify(data) {
  const expected = Object.fromEntries(tables.map(table => [table, 0]));
  let disabled = 0, pairs = 0;
  for (const [guild, users] of entries(data["memory-preferences"])) {
    for (const [id, since] of entries(users)) {
      expected.memory_preferences++;
      if (since === 0) disabled++;
      check(statement("SELECT since FROM memory_preferences WHERE guild_id=? AND user_id=?").get(guild, id)?.since,
        since, "memory preference / re-enable cutoff");
    }
  }
  for (const [channel, { guildId, turns }] of entries(data["ai-turn-log"].channels)) {
    const actual = readPairs(guildId ?? null, channel);
    const grouped = [];
    for (const turn of turns) {
      const last = grouped.at(-1);
      if (turn.role === "assistant" && last?.[0].role === "user" && !last[1]) {
        last[1] = turn;
        pairs++;
      } else grouped.push([turn, null]);
    }
    check(actual, grouped, "channel turns / exchange boundaries");
    const membership = statement(`SELECT e.seq,m.user_id FROM exchanges e JOIN exchange_members m ON e.id=m.exchange_id
      WHERE e.channel_id=? ORDER BY e.seq,m.user_id`).all(channel);
    const members = new Map();
    for (const row of membership) {
      if (!members.has(row.seq)) members.set(row.seq, []);
      members.get(row.seq).push(row.user_id);
    }
    for (const [index, [first, answer]] of grouped.entries()) {
      if (first.role === "event") expected.channel_events++;
      else {
        expected.exchanges++;
        const ids = [...new Set([...participants(first), ...participants(answer ?? {})])].sort();
        expected.exchange_members += ids.length;
        check(members.get(index + 1) || [], ids, "exchange members");
      }
    }
  }
  for (const [guild, users] of entries(data["user-profiles"])) {
    for (const [id, entry] of entries(users)) {
      expected.user_profiles++;
      expected.pending_interactions += entry.pendingInteractions?.length ?? 0;
      for (const row of entry.pendingInteractions ?? []) expected.pending_sources += new Set(row.sourceIds).size;
      for (const alias of entry.aliases ?? []) expected.alias_evidence += alias.evidence?.length ?? 0;
      check(readUser(guild, id), { pendingInteractions: [], ...entry }, "profile / pending interactions / alias evidence");
    }
  }
  for (const [guild, entry] of entries(data["guild-profiles"])) {
    expected.guild_profiles++;
    expected.pending_contexts += entry.pendingContexts?.length ?? 0;
    check(readGuild(guild), { pendingContexts: [], ...entry }, "guild profile / pending contexts");
  }
  for (const [guild, users] of entries(data.familiarity)) {
    for (const [id, { name, count }] of entries(users)) {
      expected.familiarity++;
      check({ ...statement("SELECT name,count FROM familiarity WHERE guild_id=? AND user_id=?").get(guild, id) },
        { name, count }, "familiarity");
    }
  }
  for (const [guild, posts] of entries(data["repost-police"])) {
    expected.repost_settings++;
    check(statement("SELECT enabled FROM repost_settings WHERE guild_id=?").get(guild)?.enabled, Number(posts !== false), "repost settings");
    if (posts === false) continue;
    for (const [key, rows] of entries(posts)) {
      expected.repost_sightings += rows.length;
      const actual = statement(`SELECT message_id m,channel_id c,user_id u,at t FROM repost_sightings
        WHERE guild_id=? AND post_key=? ORDER BY rowid`).all(guild, key).map(row => ({ ...row }));
      check(actual, rows, "repost sightings");
    }
  }
  for (const [id, entry] of entries(data["message-provenance"])) {
    expected.provenance++;
    expected.provenance_sources += entry.sources.length;
    for (const source of entry.sources) expected.provenance_authors += new Set(source.authorIds).size;
    check(readProvenance(id), { channelId: null, ...entry }, "provenance");
  }
  check(counts(), expected, "table counts");
  check(statement(`SELECT count(*) n FROM alias_evidence WHERE speaker_id IS NOT json_extract(body,'$.speakerId')
    OR message_id IS NOT json_extract(body,'$.messageId')`).get().n, 0, "alias evidence indexes");
  check(statement(`SELECT count(*) n FROM provenance_authors a JOIN provenance_sources s ON s.id=a.source_id
    WHERE NOT EXISTS (SELECT 1 FROM json_each(s.body,'$.authorIds') WHERE value=a.user_id)`).get().n,
    0, "provenance authors");
  check(statement(`SELECT count(*) n FROM pending_sources a JOIN pending_interactions p ON p.id=a.interaction_id
    WHERE NOT EXISTS (SELECT 1 FROM json_each(p.body,'$.sourceIds') WHERE value=a.user_id)`).get().n,
    0, "pending interaction sources");
  check(statement(`SELECT count(*) n FROM channel_events WHERE user_id IS NOT json_extract(body,'$.userId')
    OR at IS NOT coalesce(json_extract(body,'$.at'),0)`).get().n, 0, "event authors / retention");
  check(statement("SELECT count(*) n FROM memory_preferences WHERE since=0").get().n, disabled, "disabled members");
  check(statement("SELECT count(*) n FROM exchanges WHERE answer IS NOT NULL").get().n, pairs, "paired replies");
  if (hasSearch(getDatabase())) {
    check(statement("SELECT count(*) n FROM search_fts").get().n,
      expected.exchanges + expected.channel_events, "search index count");
    for (const [table, rowid, answer] of [["exchanges", "id", "answer"], ["channel_events", "-id", "NULL"]]) {
      check(statement(`SELECT count(*) n FROM ${table} LEFT JOIN search_fts ON search_fts.rowid=${rowid}
        WHERE terms IS NOT search_terms(body,${answer})`).get().n, 0, "search index contents");
    }
  }
  check(statement("PRAGMA foreign_key_check").all(), [], "foreign keys");
  check(statement("PRAGMA integrity_check").get().integrity_check, "ok", "database integrity");
  return { ...expected, disabled, pairs };
}

function main() {
  const { values } = parseArgs({ options: {
    "data-dir": { type: "string" }, "dry-run": { type: "boolean" },
    verify: { type: "boolean" }, force: { type: "boolean" },
  } });
  if (!values.force) {
    const check = spawnSync("pgrep", ["-f", "(^|[[:space:]/])src/index[.]js([[:space:]]|$)"]);
    if (check.status !== 1) throw Error(check.status === 0 ? "Stop src/index.js before migration" : "Cannot check running processes");
  }
  const dir = path.resolve(values["data-dir"] || DATA_DIR);
  const data = readLegacy(dir);
  const dry = values["dry-run"];
  process.env.XIBAO_DB_PATH = dry ? ":memory:" : values["data-dir"]
    ? path.join(dir, "xibao.sqlite") : process.env.XIBAO_DB_PATH || path.join(dir, "xibao.sqlite");
  getDatabase({ importing: true });
  const result = withTransaction(() => {
    const imported = statement("SELECT 1 FROM imports WHERE name='legacy-json'").get();
    if (imported && !values.verify) throw Error("Already migrated. Use --verify to compare without importing again.");
    if (!imported) {
      if (Object.values(counts()).some(Boolean)) throw Error("Refusing to overwrite a nonempty database");
      importData(data);
      statement("INSERT INTO imports VALUES ('legacy-json',?)").run(Date.now());
    }
    const summary = values.verify || dry ? verify(data) : counts();
    return { dryRun: Boolean(dry), imported: !imported && !dry, verified: Boolean(values.verify || dry), ...summary };
  });
  console.log(JSON.stringify(result));
}

try { main(); }
catch (error) { console.error("[migration]", error.message); process.exitCode = 1; }
finally { closeDatabase(); }
