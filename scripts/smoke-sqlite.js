// Exercise the CLI and the public stores in a private directory. Copy src too
// so the remaining JSON settings never point into an operator's workspace.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "xibao-sqlite-"));
const dir = path.join(root, "data");
const dbPath = path.join(dir, "xibao.sqlite");
const load = name => require(path.join(root, "src", name));
const cli = path.resolve(__dirname, "migrate-to-sqlite.js");
process.env.XIBAO_DB_PATH = dbPath;
process.env.DISCORD_TOKEN = "smoke";
process.env.AI_TURN_LOG_RETENTION_DAYS = "90";
const g = "999999999999999991", alice = "999999999999999992", bob = "999999999999999993";
const channel = "999999999999999994", now = Date.now();
const old = now - 100 * 86400000;
const data = {
  "memory-preferences": { [g]: { quiet: 0, [bob]: now - 1000 } },
  "ai-turn-log": { channels: { [channel]: { guildId: g, turns: [
    { role: "assistant", content: "舊版單筆", at: old },
    { role: "user", content: "共用回憶", userId: bob, at: now, scope: { kind: "group", members: [alice, bob] } },
    { role: "assistant", content: "回應共用", userId: "bot", at: now },
    { role: "event", content: "本週露營", userId: alice, at: now, scope: { kind: "channel" } },
    { role: "user", content: "私人的提問", userId: bob, at: now },
    { role: "assistant", content: "個人答覆", at: now },
  ] } } },
  "user-profiles": { [g]: {
    [alice]: { name: "甲", observations: [], profile: "甲的資料", pendingInteractions: [
      { at: now, messageId: "pending", userText: "旁聽", source: "passive" },
    ] },
    [bob]: { name: "乙", observations: [], items: {}, details: [], pendingInteractions: [], aliases: [
      { alias: "小乙", evidence: [{ speakerId: alice, messageId: "a", at: now }] },
      { alias: "乙乙", evidence: [{ speakerId: "other", messageId: "b", at: now }] },
    ] },
  } },
  "guild-profiles": { [g]: { name: "群", profile: "大家喜歡露營", pendingContexts: [
    { text: "刪除這行\n保留這行", at: now, lines: [
      { text: "刪除這行", speakerId: alice }, { text: "保留這行", speakerId: bob },
    ] },
  ] } },
  familiarity: { [g]: { [alice]: { name: "甲", count: 20 }, [bob]: { name: "乙", count: 10 } } },
  "repost-police": { disabled: false, [g]: { "x:1": [
    { m: "past", c: channel, u: bob, t: old }, { m: "recent", c: channel, u: alice, t: now },
  ] } },
  "message-provenance": {
    recap: { guildId: g, channelId: channel, kind: "回顧", createdAt: now, sources: [
      { label: "共同", text: "混合來源", authorIds: [alice, bob] },
      { label: "另一則", text: "其他來源", authorIds: [bob] },
    ] },
    expired: { guildId: g, channelId: channel, kind: "故事", createdAt: old, sources: [
      { text: "過期", authorIds: [bob] },
    ] },
  },
};

function migrate(folder, ...flags) {
  return JSON.parse(execFileSync(process.execPath, [cli, "--data-dir", folder, "--force", ...flags],
    { cwd: root, encoding: "utf8", stdio: "pipe" }));
}

function seed(folder, records) {
  fs.mkdirSync(folder, { recursive: true });
  for (const [name, value] of Object.entries(records)) {
    fs.writeFileSync(path.join(folder, name + ".json"), JSON.stringify(value));
  }
}

function testSearchUpgrade() {
  const { DatabaseSync } = require("node:sqlite");
  const { migrate } = load("storage/schema");
  const { hasSearch, configureSearch } = load("storage/search");
  const db = new DatabaseSync(":memory:");
  try {
    // The v1 tables touched by the upgrade, with overlapping rowids.
    db.exec(`
      PRAGMA user_version=1;
      CREATE TABLE exchanges (id INTEGER PRIMARY KEY,guild_id TEXT,channel_id TEXT,seq INTEGER,
        at INTEGER,body TEXT,answer TEXT,turns INTEGER);
      CREATE TABLE channel_events (guild_id TEXT,channel_id TEXT,seq INTEGER,user_id TEXT,
        at INTEGER,body TEXT,PRIMARY KEY(channel_id,seq));
      CREATE VIEW channel_history AS SELECT * FROM exchanges;
      INSERT INTO exchanges VALUES (1,'g','c',1,1,'{"content":"出國度假"}',NULL,1);
      INSERT INTO channel_events VALUES ('g','c',2,'u',1,'{"content":"海灘集合"}');
    `);
    migrate(db);
    assert.equal(db.prepare("SELECT count(*) n FROM channel_history").get().n, 2);
    if (!hasSearch(db)) return;
    const hits = term => db.prepare("SELECT rowid FROM search_fts WHERE search_fts MATCH ?")
      .all(term).map(r => r.rowid);
    assert.deepEqual(hits("conceptabroad"), [1]);
    assert.deepEqual(hits("海灘"), [-1]);
    db.exec(`UPDATE exchanges SET answer='{"content":"機票"}'; VACUUM`);
    assert.deepEqual(hits("機票"), [1]);
    assert.deepEqual(hits("海灘"), [-1]);
    db.exec("DELETE FROM channel_events");
    assert.deepEqual(hits("海灘"), []);
    configureSearch(db, false);
    assert.equal(hasSearch(db), false);
    db.exec("DELETE FROM exchanges");
    configureSearch(db);
    assert.deepEqual(hits("機票"), []);
  } finally {
    db.close();
  }
}

async function test() {
  fs.cpSync(path.resolve(__dirname, "../src"), path.join(root, "src"), { recursive: true });
  fs.symlinkSync(path.resolve(__dirname, "../node_modules"), path.join(root, "node_modules"), "junction");
  process.chdir(root);
  testSearchUpgrade();
  const { statement, closeDatabase, withTransaction, getDatabase, afterCommit } = load("storage/database");
  const { readPairs } = load("storage/history");
  const profiles = load("user-profile-store"), guilds = load("guild-profile-store");
  const prefs = load("memory-preferences"), memory = load("ai/memory"), aliases = load("ai/alias-extractor");
  const provenance = load("message-provenance"), familiarity = load("familiarity"), repost = load("repost-store");
  const { eraseUserData, eraseGuildData, listStoredGuildIds } = load("data-erasure");
  const { handleControl } = load("memory-commands");
  const { runRetentionSweep } = load("data-retention");
  seed(dir, data);
  const mtime = name => fs.statSync(path.join(dir, name + ".json"), { bigint: true }).mtimeNs;
  const originalTimes = new Map(Object.keys(data).map(name => [name, mtime(name)]));
  const dry = migrate(dir, "--dry-run");
  assert.equal(fs.existsSync(dbPath), false);
  assert.deepEqual([dry.disabled, dry.pairs, dry.channel_events, dry.alias_evidence, dry.provenance_authors], [1, 2, 1, 2, 4]);
  assert.throws(() => getDatabase(), /Legacy data/);
  process.env.XIBAO_DB_PATH = path.join(root, "custom", "test.sqlite");
  assert.throws(() => getDatabase({ checkProjectData: true }), /Legacy data/);
  process.env.XIBAO_DB_PATH = dbPath;
  const result = migrate(dir, "--verify");
  assert.ok(result.imported && result.verified);
  assert.equal(migrate(dir, "--verify").imported, false);
  assert.throws(() => migrate(dir), /Already migrated/);
  const { DatabaseSync } = require("node:sqlite");
  const broken = path.join(root, "broken");
  seed(broken, { ...data, familiarity: { [g]: { [alice]: { name: "甲", count: -1 } } } });
  assert.throws(() => migrate(broken, "--verify"));
  const failed = new DatabaseSync(path.join(broken, "xibao.sqlite"));
  assert.equal(failed.prepare("SELECT count(*) n FROM exchanges").get().n, 0);
  assert.equal(failed.prepare("SELECT count(*) n FROM imports").get().n, 0);
  failed.close();
  console.log("SQLite migration, dry-run, verification, opt-out guard and failed import rollback passed.");

  for (const [key, value] of Object.entries({ journal_mode: "wal", foreign_keys: 1, busy_timeout: 5000, synchronous: 1, user_version: 2 })) {
    assert.equal(Object.values(statement("PRAGMA " + key).get())[0], value);
  }
  assert.equal(prefs.allowed(g, "quiet"), false);
  let started = false;
  assert.throws(() => withTransaction(async () => { started = true; }), /synchronous/);
  assert.equal(started, false);
  assert.equal(prefs.allowed(g, bob, now - 1100), false);
  assert.equal(prefs.allowed(g, bob, now), true);
  assert.equal(familiarity.getFamiliarityRoster(g)[0].userId, alice);
  assert.equal(repost.isRepostPoliceOn("disabled"), false);
  assert.equal(profiles.getUserProfile(g, alice).pendingInteractions[0].source, "passive");
  assert.equal(guilds.getGuildProfile(g).profile, "大家喜歡露營");
  assert.equal(provenance.getProvenance("recap").sources.length, 2);
  const request = { guildId: g, channelId: channel, userId: bob, recall: true, maxChars: 1000, maxHits: 3,
    maxTurns: 8, query: "共用回憶", scope: { kind: "group", members: [alice, bob] } };
  assert.match(memory.getConversationContext(request).block, /回應共用/);
  memory.recordExchange(channel, g, 8, { userId: bob, content: "引文提問", sourceIds: [alice] },
    { content: "引文回答", messageId: "sent" });
  profiles.appendPendingInteraction(g, bob, "乙", "新提問", "新回答", { messageId: "new" });
  profiles.appendPendingInteraction(g, bob, "乙", "引文", "轉述甲的話", { messageId: "quote", sourceIds: [alice] });
  closeDatabase();
  assert.equal(profiles.getPendingInteractions(g, bob)[0].userText, "新提問");
  assert.equal(readPairs(g, channel).at(-1)[1].content, "引文回答");
  assert.throws(() => migrate(dir, "--verify"), /Verification failed/);

  const checkIndex = () => {
    if (!load("storage/search").hasSearch(getDatabase())) return;
    assert.equal(statement("SELECT count(*) n FROM search_fts").get().n,
      statement("SELECT count(*) n FROM channel_history").get().n);
  };
  checkIndex();
  const tables = statement("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'search_fts_*'").all().map(row => row.name);
  const dump = () => tables.map(name => statement(`SELECT * FROM ${name} ORDER BY rowid`).all());
  const baseline = dump();
  const revision = prefs.revision(g);
  const lines = [{ userId: bob, messageId: "alias-input", content: "打招呼" }];
  assert.equal(aliases.recordAliasContext(g, lines), 1);
  const off = () => handleControl({ user: { id: alice }, guildId: g, reply: async ({ content }) => content }, "off", []);
  getDatabase().exec(`CREATE TEMP TRIGGER fail_erase BEFORE DELETE ON repost_sightings
    BEGIN SELECT RAISE(ABORT,'forced rollback'); END`);
  assert.throws(() => eraseUserData(g, alice), /forced rollback/);
  await assert.rejects(off(), /forced rollback/);
  assert.throws(() => eraseGuildData(g), /forced rollback/);
  assert.deepEqual(dump(), baseline);
  assert.equal(prefs.revision(g), revision);
  assert.equal(aliases.recordAliasContext(g, lines), 0);
  assert.equal(memory.getChannelAIHistory(channel).length, 2);
  getDatabase().exec("DROP TRIGGER fail_erase");
  assert.throws(() => withTransaction(() => {
    eraseUserData(g, alice, [], { disable: true });
    assert.equal(prefs.allowed(g, alice), false);
    throw Error("outer rollback");
  }), /outer rollback/);
  assert.deepEqual(dump(), baseline);
  assert.equal(prefs.revision(g), revision);
  let callbacks = 0;
  withTransaction(() => {
    assert.throws(() => withTransaction(() => {
      afterCommit(() => callbacks++);
      prefs.setEnabled(g, bob, false);
      throw Error("savepoint");
    }), /savepoint/);
    afterCommit(() => callbacks++);
    assert.equal(prefs.allowed(g, bob), true);
  });
  assert.equal(callbacks, 1);
  assert.equal(prefs.revision(g), revision);
  assert.match(await off(), /持續停用/);
  assert.equal(prefs.revision(g), revision + 1);
  assert.equal(aliases.recordAliasContext(g, lines), 1);
  assert.deepEqual(memory.getChannelAIHistory(channel), []);
  assert.equal(memory.getConversationContext(request).hits, 0);
  assert.equal(prefs.allowed(g, alice), false);
  assert.equal(guilds.getPendingContexts(g)[0].text, "保留這行");
  assert.deepEqual(profiles.getPendingInteractions(g, bob).map(row => row.messageId), ["new"]);
  assert.deepEqual(profiles.getUserProfile(g, bob).aliases.map(a => a.alias), ["乙乙"]);
  assert.deepEqual(provenance.getProvenance("recap").sources.map(s => s.text), ["其他來源"]);
  assert.doesNotMatch(JSON.stringify(dump()), /甲的資料|共用回憶|引文回答|本週露營|旁聽|混合來源|刪除這行/);
  const remaining = dump();
  for (const [table, rows] of tables.map((table, i) => [table, remaining[i]])) {
    if (table !== "memory_preferences") assert.ok(!JSON.stringify(rows).includes(alice), table);
  }
  console.log("SQLite restart, nested rollback, atomic member / guild erasure and commit-only invalidation passed.");

  runRetentionSweep(null);
  checkIndex();
  assert.equal(statement("SELECT 1 FROM provenance WHERE message_id='expired'").get(), undefined);
  assert.equal(statement("SELECT count(*) n FROM repost_sightings").get().n, 0);
  assert.equal(readPairs(g, channel).length, 1);
  assert.equal(readPairs(g, channel)[0][0].content, "私人的提問");
  assert.equal(eraseUserData(g, bob).profile, 1);
  assert.equal(prefs.allowed(g, bob), true);
  assert.equal(profiles.getUserProfile(g, bob), null);
  assert.equal(provenance.getProvenance("recap"), null);
  assert.equal(readPairs(g, channel).length, 0);
  for (let i = 0; i <= 250; i++) {
    memory.recordExchange(channel, g, 8, { userId: bob, content: "Q" + i }, { content: "A" + i });
  }
  const pairs = readPairs(g, channel);
  assert.equal(pairs.length, 250);
  assert.equal(pairs[0][0].content, "Q1");
  assert.equal(pairs.at(-1)[1].content, "A250");
  checkIndex();
  assert.equal(eraseGuildData(g).turns, 500);
  checkIndex();
  assert.deepEqual(listStoredGuildIds(), ["disabled"]);
  assert.equal(prefs.allowed(g, alice), true);
  assert.equal(statement("PRAGMA foreign_key_check").all().length, 0);
  for (const [name, value] of Object.entries(data)) {
    const file = path.join(dir, name + ".json");
    assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(value));
    assert.equal(mtime(name), originalTimes.get(name));
    assert.equal(fs.existsSync(file + ".bak"), false);
  }
  closeDatabase();
  assert.deepEqual(listStoredGuildIds(), ["disabled"]);
  console.log("SQLite retention, 500-turn cap, post-restart erasure and unchanged legacy files passed.");
}

const original = process.cwd();
test().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  load("storage/database").closeDatabase();
  process.chdir(original);
  fs.rmSync(root, { recursive: true, force: true });
});
