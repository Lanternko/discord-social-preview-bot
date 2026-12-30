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

// Slash searches and post-generation rechecks always fetch fresh data.
// Only the message event for this exact channel can supply a local snapshot.
async function openReadSource(interaction, id, { useEvent = false } = {}) {
  const { guild, guildId, channelId } = interaction;
  const user = interaction.user ?? interaction.author;
  if (!id || !user?.id || !guildId || guild?.id !== guildId) return false;
  try {
    const local = useEvent && id === channelId;
    const cached = local && interaction.channel;
    const channel = cached?.permissionsFor && !cached.partial
      ? cached : await guild.channels.fetch(id, { force: true });
    if (channel?.guildId !== guildId || channel.id !== id) return false;
    if (!isText(channel) && !(channelId === id && channel.isThread?.())) return false;
    const author = local && interaction.member;
    const me = local && guild.members.me;
    const [member, bot] = await Promise.all([
      author?.id === user.id && !author.partial ? author : guild.members.fetch({ user: user.id, force: true }),
      me?.id && !me.partial ? me : guild.members.fetchMe({ force: true }),
    ]);
    if (!member || !bot) return false;
    const privateThread = channel.type === ChannelType.PrivateThread;
    for (const reader of [member, bot]) {
      const permissions = channel.permissionsFor(reader);
      if (!permissions?.has(read)) return false;
      if (privateThread && !permissions.has(Flags.ManageThreads) &&
          !await channel.members.fetch({ member: reader.id, force: true })) return false;
    }
    // Historical authors need not still belong to the guild. Their consent
    // and re-enable timestamps are checked locally by the memory readers.
    return { channel, privateThread, stillReadable: () => canReadSource(interaction, id) };
  } catch {
    return false;
  }
}

async function canReadSource(interaction, id) {
  return Boolean(await openReadSource(interaction, id));
}

module.exports = { publicSource, canReadSource, openReadSource };
