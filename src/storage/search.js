const { indexText } = require("../ai/memory/concepts");

const available = new WeakSet();
const sources = [
  { table: "exchanges", id: "id", answer: "answer" },
  { table: "channel_events", id: "id", answer: null },
];

// Positive rowids index exchanges, negative rowids index channel events.
// A database may move between SQLite builds. Rebuild after an interval with
// no FTS support, including rows imported or erased during that interval.
function configureSearch(db, supported = db.prepare("SELECT 1 FROM pragma_module_list WHERE name='fts5'").get()) {
  const installed = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='exchanges_search_insert'").get();
  if (supported) {
    db.function("search_terms", { deterministic: true }, indexText);
    available.add(db);
  } else available.delete(db);
  if (Boolean(installed) === Boolean(supported)) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (supported) {
      db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(terms); DELETE FROM search_fts");
    }
    for (const { table, id, answer } of sources) {
      const sign = answer ? "" : "-";
      const name = table + "_search_";
      if (!supported) {
        for (const op of ["insert", "update", "delete"]) db.exec("DROP TRIGGER IF EXISTS " + name + op);
        continue;
      }
      const insert = `INSERT INTO search_fts(rowid,terms)
        VALUES (${sign}new.${id},search_terms(new.body,${answer ? "new.answer" : "NULL"}));`;
      const remove = `DELETE FROM search_fts WHERE rowid=${sign}old.${id};`;
      db.exec(`
        INSERT INTO search_fts(rowid,terms)
          SELECT ${sign}${id},search_terms(body,${answer || "NULL"}) FROM ${table};
        CREATE TRIGGER ${name}insert AFTER INSERT ON ${table} BEGIN ${insert} END;
        CREATE TRIGGER ${name}delete AFTER DELETE ON ${table} BEGIN ${remove} END;
        CREATE TRIGGER ${name}update AFTER UPDATE ON ${table} BEGIN ${remove} ${insert} END;
      `);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function hasSearch(db) { return available.has(db); }

module.exports = { configureSearch, hasSearch };
