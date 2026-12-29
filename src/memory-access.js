const { PermissionsBitField: { Flags }, ChannelType } = require("discord.js");
const read = [Flags.ViewChannel, Flags.ReadMessageHistory];
const isText = ch => ch?.type === ChannelType.GuildText || ch?.type === ChannelType.GuildAnnouncement;

// A public recap has no single requester. Never export a restricted source
// into a different channel, even if the bot itself can read it.
function publicSource(channel, guild) {
  if (!isText(channel) || channel.guildId !== guild?.id || !guild.roles?.everyone || !guild.members?.me) return false;
  if (!channel.permissionsFor(guild.roles.everyone)?.has(read) ||
      !channel.permissionsFor(guild.members.me)?.has(read)) return false;
  return !channel.permissionOverwrites.cache.some(o => o.deny.any(read));
}

// Slash search allows one explicitly selected text channel, or the invoking
// channel/thread. Threads are never used as remote sources.
async function openReadSource(interaction, id) {
  const { guild, guildId, user, channelId } = interaction;
  if (!id || !guildId || guild?.id !== guildId) return false;
  try {
    const channel = await guild.channels.fetch(id, { force: true });
    if (channel?.guildId !== guildId || channel.id !== id) return false;
    if (!isText(channel) && !(channelId === id && channel.isThread?.())) return false;
    const [member, bot] = await Promise.all([
      guild.members.fetch({ user: user.id, force: true }),
      guild.members.fetchMe({ force: true }),
    ]);
    if (!member || !bot) return false;
    const readable = async m => {
      if (!m || !channel.permissionsFor(m)?.has(read)) return false;
      if (channel.type === ChannelType.PrivateThread &&
          !channel.permissionsFor(m).has(Flags.ManageThreads) &&
          !await channel.members.fetch({ member: m.id, force: true })) return false;
      return true;
    };
    if (!await readable(member) || !await readable(bot)) return false;

    // Reuse the fresh channel and one membership check per source across
    // the reply reference, Discord window and retained conversation pairs.
    const checks = new Map([[user.id, true], [bot.id, true]]);
    const canReadMember = id => {
      if (!checks.has(id)) {
        checks.set(id, (async () => {
          try {
            return await readable(await guild.members.fetch({ user: id }));
          } catch {
            return false;
          }
        })());
      }
      return checks.get(id);
    };
    const stillReadable = async () => {
      const fresh = await openReadSource(interaction, id);
      if (!fresh) return false;
      // Denied rows never entered the prompt. Only a loss of access to
      // previously readable sources can invalidate the pending answer.
      const results = await Promise.all([...checks].map(async ([memberId, granted]) =>
        !await granted || fresh.canReadMember(memberId)));
      return results.every(Boolean);
    };
    return { channel, canReadMember, stillReadable };
  } catch {
    return false;
  }
}

async function canReadSource(interaction, id) {
  return Boolean(await openReadSource(interaction, id));
}

module.exports = { publicSource, canReadSource, openReadSource };
