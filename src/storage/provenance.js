const { statement } = require("./database");

// Caller owns the transaction. Keep a source as a unit when it quotes several
// people, with an indexed reverse lookup for each author.
function insertProvenance(id, entry) {
  statement("INSERT OR REPLACE INTO provenance VALUES (?,?,?,?,?)")
    .run(id, entry.guildId, entry.channelId ?? null, entry.kind, entry.createdAt);
  for (const source of entry.sources) {
    const { lastInsertRowid } = statement("INSERT INTO provenance_sources(message_id,body) VALUES (?,?)")
      .run(id, JSON.stringify(source));
    for (const author of new Set(source.authorIds || [])) {
      statement("INSERT INTO provenance_authors VALUES (?,?)").run(lastInsertRowid, author);
    }
  }
}

function readProvenance(messageId) {
  const row = statement(`SELECT guild_id AS guildId,channel_id AS channelId,kind,created_at AS createdAt
    FROM provenance WHERE message_id=?`).get(messageId);
  if (!row) return null;
  const sources = statement("SELECT body FROM provenance_sources WHERE message_id=? ORDER BY id")
    .all(messageId).map(r => JSON.parse(r.body));
  return { ...row, sources };
}

module.exports = { insertProvenance, readProvenance };
