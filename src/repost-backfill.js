// Explicit one-shot request. Run inside the bot so history and live messages
// share the same store, permission checks and opt-out state.
const fs = require("node:fs");
const { PermissionsBitField: { Flags } } = require("discord.js");
const store = require("./repost-store");
const prefs = require("./memory-preferences");
const { shouldIgnoreMessage, extractPreviewLinks } = require("./url-routing");
const { resolvePostKey } = require("./repost-police");
const { shouldHandleMention } = require("./mention");

async function backfillChannel(client, channel, end) {
  const { guildId } = channel;
  const permissions = channel.permissionsFor(channel.guild.members.me);
  if (!permissions?.has([Flags.ViewChannel, Flags.ReadMessageHistory])) {
    throw new Error("Missing channel history permission");
  }
  const revision = prefs.revision(guildId);
  const active = () => store.isRepostPoliceOn(guildId) &&
    client.guilds.cache.has(guildId) && revision === prefs.revision(guildId);
  let before;
  let scanned = 0;
  let matched = 0;
  while (true) {
    if (!active()) throw new Error("Settings changed or guild disabled");
    const page = await channel.messages.fetch({ limit: 100, before, cache: false });
    if (!page.size) break;
    for (const m of page.values()) {
      const at = m.createdTimestamp;
      if (at >= end || at < Date.now() - store.REPOST_WINDOW_MS) continue;
      scanned++;
      if (shouldIgnoreMessage(m) || !prefs.canUseMessage(m) || shouldHandleMention(m, client)) continue;
      const links = extractPreviewLinks(m.content);
      if (!links.length) continue;
      const keys = await Promise.all(links.map(({ url }) => resolvePostKey(url)));
      const unique = [...new Set(keys.filter(Boolean))];
      if (!unique.length || at < Date.now() - store.REPOST_WINDOW_MS) continue;
      if (!active()) throw new Error("Settings changed or guild disabled");
      store.recordSightings(guildId, unique, {
        messageId: m.id, channelId: channel.id, userId: m.author.id, at,
      });
      matched++;
    }
    const oldest = page.last();
    if (page.size < 100 || oldest.createdTimestamp < Date.now() - store.REPOST_WINDOW_MS) break;
    if (before === oldest.id) throw new Error("History cursor stalled");
    before = oldest.id;
  }
  console.log(`[repost-history] done channel=${channel.id} scanned=${scanned} matched=${matched} manageMessages=${permissions.has(Flags.ManageMessages)}`);
}

async function backfillRequested(client) {
  const file = store.STORE_PATH + ".request";
  if (!fs.existsSync(file)) return;
  const ids = fs.readFileSync(file, "utf8").trim().split(/\s+/);
  if (!ids.every(id => /^\d{17,20}$/.test(id))) throw new Error("Invalid channel list");
  const end = Date.now();
  fs.renameSync(file, file + "." + end);
  for (const id of new Set(ids)) {
    try {
      const channel = await client.channels.fetch(id);
      if (!channel?.guild || !channel.messages) throw new Error("Invalid guild channel");
      await backfillChannel(client, channel, end);
    } catch (err) {
      console.warn(`[repost-history] failed channel=${id}: ${err.message}`);
    }
  }
}
module.exports = { backfillRequested };
