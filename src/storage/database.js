const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { isAsyncFunction } = require("node:util/types");
const { migrate } = require("./schema");

const DATA_DIR = path.join(__dirname, "..", "..", "data");
const LEGACY_FILES = [
  "memory-preferences", "ai-turn-log", "user-profiles", "guild-profiles",
  "familiarity", "repost-police", "message-provenance",
];
let db;
const statements = new Map();
const transactions = [];

function getDatabase({ importing = false, checkProjectData = false } = {}) {
  if (db) return db;
  const filename = process.env.XIBAO_DB_PATH || path.join(DATA_DIR, "xibao.sqlite");
  if (filename !== ":memory:") {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.closeSync(fs.openSync(filename, "a", 0o600));
  }
  const connection = new DatabaseSync(filename);
  try {
    connection.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL");
    migrate(connection);
    // A blank database must never silently re-enable the old opt-out list.
    const directories = new Set([path.dirname(filename)]);
    if (checkProjectData) directories.add(DATA_DIR);
    if (!importing && filename !== ":memory:" &&
        !connection.prepare("SELECT 1 FROM imports WHERE name='legacy-json'").get() &&
        [...directories].some(dir => LEGACY_FILES.some(name =>
          fs.statSync(path.join(dir, name + ".json"), { throwIfNoEntry: false })))) {
      throw Error("Legacy data found. Stop the bot and run scripts/migrate-to-sqlite.js --verify first.");
    }
    db = connection;
    return db;
  } catch (error) {
    connection.close();
    throw error;
  }
}

function statement(sql) {
  if (!statements.has(sql)) statements.set(sql, getDatabase().prepare(sql));
  return statements.get(sql);
}

function afterCommit(fn) {
  if (transactions.length) transactions.at(-1).push(fn);
  else fn();
}

// No awaits between BEGIN and COMMIT. Savepoint callbacks are promoted only
// when their scope succeeds and run only once the outermost commit succeeds.
function withTransaction(fn) {
  if (isAsyncFunction(fn)) throw TypeError("SQLite transactions must be synchronous");
  const conn = getDatabase();
  const depth = transactions.length;
  const point = "nested_" + depth;
  conn.exec(depth ? "SAVEPOINT " + point : "BEGIN IMMEDIATE");
  const callbacks = [];
  transactions.push(callbacks);
  let value;
  try {
    value = fn(conn);
    if (value?.then) throw TypeError("SQLite transactions must be synchronous");
    conn.exec(depth ? "RELEASE " + point : "COMMIT");
  } catch (error) {
    conn.exec(depth ? `ROLLBACK TO ${point}; RELEASE ${point}` : "ROLLBACK");
    throw error;
  } finally {
    transactions.pop();
  }
  for (const callback of callbacks) afterCommit(callback);
  return value;
}

function closeDatabase() {
  if (transactions.length) throw Error("Cannot close an active transaction");
  statements.clear();
  db?.close();
  db = undefined;
}

function resetDatabaseForTests(filename = ":memory:") {
  closeDatabase();
  process.env.XIBAO_DB_PATH = filename;
  return getDatabase();
}

module.exports = { DATA_DIR, LEGACY_FILES, getDatabase, statement, withTransaction, afterCommit, closeDatabase, resetDatabaseForTests };
