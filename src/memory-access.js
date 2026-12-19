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
async function canReadSource(interaction, id) {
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
    for (const m of [member, bot]) {
      if (!channel.permissionsFor(m)?.has(read)) return false;
      if (channel.type === ChannelType.PrivateThread &&
          !channel.permissionsFor(m).has(Flags.ManageThreads) &&
          !await channel.members.fetch({ member: m.id, force: true })) return false;
    }
    return true;
  } catch {
    return false;
  }
}

module.exports = { publicSource, canReadSource };
