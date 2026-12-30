const { configureSearch } = require("./search");

// Append a migration here for each schema version. Discord snowflakes never
// pass through JS numbers, even when this is the first import of an old guild.
const migrations = [`
CREATE TABLE memory_preferences (
  guild_id TEXT NOT NULL, user_id TEXT NOT NULL, since INTEGER NOT NULL CHECK(since >= 0),
  PRIMARY KEY(guild_id,user_id)
) STRICT;

CREATE TABLE exchanges (
  id INTEGER PRIMARY KEY, guild_id TEXT, channel_id TEXT NOT NULL, seq INTEGER NOT NULL,
  at INTEGER NOT NULL, body TEXT NOT NULL, answer TEXT,
  turns INTEGER GENERATED ALWAYS AS (1 + (answer IS NOT NULL)) STORED,
  UNIQUE(channel_id,seq)
) STRICT;
CREATE INDEX exchanges_by_age ON exchanges(at);
CREATE INDEX exchanges_by_guild ON exchanges(guild_id,channel_id,seq);
CREATE INDEX exchange_turn_counts ON exchanges(channel_id,turns);
CREATE TABLE exchange_members (
  exchange_id INTEGER REFERENCES exchanges ON DELETE CASCADE,
  user_id TEXT NOT NULL, PRIMARY KEY(exchange_id,user_id)
) STRICT;
CREATE INDEX exchanges_by_member ON exchange_members(user_id,exchange_id);
CREATE TABLE channel_events (
  guild_id TEXT, channel_id TEXT NOT NULL, seq INTEGER NOT NULL,
  user_id TEXT, at INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(channel_id,seq)
) STRICT;
CREATE INDEX events_by_author ON channel_events(guild_id,user_id);
CREATE INDEX events_by_age ON channel_events(at);
CREATE INDEX events_by_channel ON channel_events(guild_id,channel_id,seq);
CREATE VIEW channel_history AS
  SELECT guild_id,channel_id,seq,at,body,answer,turns FROM exchanges UNION ALL
  SELECT guild_id,channel_id,seq,at,body,NULL,1 FROM channel_events;

CREATE TABLE user_profiles (
  guild_id TEXT NOT NULL, user_id TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY(guild_id,user_id)
) STRICT;
CREATE TABLE pending_interactions (
  id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
  message_id TEXT, body TEXT NOT NULL,
  FOREIGN KEY(guild_id,user_id) REFERENCES user_profiles ON DELETE CASCADE
) STRICT;
CREATE INDEX pending_by_user ON pending_interactions(guild_id,user_id,id);
CREATE INDEX pending_by_message ON pending_interactions(guild_id,user_id,message_id);
CREATE TABLE pending_sources (
  interaction_id INTEGER REFERENCES pending_interactions ON DELETE CASCADE, user_id TEXT NOT NULL,
  PRIMARY KEY(interaction_id,user_id)
) STRICT;
CREATE INDEX pending_by_source ON pending_sources(user_id,interaction_id);
CREATE TABLE alias_evidence (
  guild_id TEXT NOT NULL, user_id TEXT NOT NULL, alias_index INTEGER NOT NULL,
  position INTEGER NOT NULL, speaker_id TEXT, message_id TEXT, body TEXT NOT NULL,
  PRIMARY KEY(guild_id,user_id,alias_index,position),
  FOREIGN KEY(guild_id,user_id) REFERENCES user_profiles ON DELETE CASCADE
) STRICT;
CREATE INDEX evidence_by_speaker ON alias_evidence(guild_id,speaker_id);

CREATE TABLE guild_profiles (guild_id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
CREATE TABLE pending_contexts (
  id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL REFERENCES guild_profiles ON DELETE CASCADE, body TEXT NOT NULL
) STRICT;
CREATE INDEX contexts_by_guild ON pending_contexts(guild_id,id);
CREATE TABLE familiarity (
  guild_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL,
  count INTEGER NOT NULL CHECK(count >= 0), PRIMARY KEY(guild_id,user_id)
) STRICT;
CREATE INDEX familiarity_roster ON familiarity(guild_id,count DESC);

CREATE TABLE repost_settings (guild_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1))) STRICT;
CREATE TABLE repost_sightings (
  guild_id TEXT NOT NULL REFERENCES repost_settings ON DELETE CASCADE,
  post_key TEXT NOT NULL, message_id TEXT NOT NULL, channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(guild_id,post_key,message_id)
) STRICT;
CREATE INDEX sightings_by_time ON repost_sightings(at);
CREATE INDEX sightings_by_guild_time ON repost_sightings(guild_id,at);
CREATE INDEX sightings_by_user ON repost_sightings(guild_id,user_id);
CREATE INDEX sightings_by_message ON repost_sightings(guild_id,message_id);

CREATE TABLE provenance (
  message_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, channel_id TEXT, kind TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX provenance_by_guild ON provenance(guild_id);
CREATE INDEX provenance_by_age ON provenance(created_at);
CREATE TABLE provenance_sources (
  id INTEGER PRIMARY KEY, message_id TEXT NOT NULL REFERENCES provenance ON DELETE CASCADE, body TEXT NOT NULL
) STRICT;
CREATE INDEX sources_by_post ON provenance_sources(message_id,id);
CREATE TABLE provenance_authors (
  source_id INTEGER REFERENCES provenance_sources ON DELETE CASCADE, user_id TEXT NOT NULL,
  PRIMARY KEY(source_id,user_id)
) STRICT;
CREATE INDEX sources_by_author ON provenance_authors(user_id,source_id);
CREATE TABLE imports (name TEXT PRIMARY KEY, imported_at INTEGER NOT NULL) STRICT;
`, `
-- FTS rowids must survive VACUUM. SQLite can renumber implicit rowids.
DROP VIEW channel_history;
CREATE TABLE events_v2 (
  id INTEGER PRIMARY KEY, guild_id TEXT, channel_id TEXT NOT NULL, seq INTEGER NOT NULL,
  user_id TEXT, at INTEGER NOT NULL, body TEXT NOT NULL, UNIQUE(channel_id,seq)
) STRICT;
INSERT INTO events_v2(guild_id,channel_id,seq,user_id,at,body) SELECT * FROM channel_events;
DROP TABLE channel_events;
ALTER TABLE events_v2 RENAME TO channel_events;
CREATE INDEX events_by_author ON channel_events(guild_id,user_id);
CREATE INDEX events_by_age ON channel_events(at);
CREATE INDEX events_by_channel ON channel_events(guild_id,channel_id,seq);
CREATE VIEW channel_history AS
  SELECT guild_id,channel_id,seq,at,body,answer,turns FROM exchanges UNION ALL
  SELECT guild_id,channel_id,seq,at,body,NULL,1 FROM channel_events;
`];

function migrate(db) {
  const { user_version: version } = db.prepare("PRAGMA user_version").get();
  if (version > migrations.length) throw Error("Unsupported newer SQLite schema");
  if (version === migrations.length) return configureSearch(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const sql of migrations.slice(version)) db.exec(sql);
    db.exec(`PRAGMA user_version = ${migrations.length}; COMMIT`);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  configureSearch(db);
}

module.exports = { migrate };
