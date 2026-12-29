const memoryPrefs = require("../../memory-preferences");
const { MessageFlags, PermissionsBitField } = require("discord.js");
const { getUserProfile, PROFILE_FIELDS, isAliasConfirmed, isItemStale, detailsOf } = require("../../user-profile-store");
const { getGuildProfile, guildProfileTextOf } = require("../../guild-profile-store");
const { eraseUserData, describeErasure } = require("../../data-erasure");
const { isStableObservation, describeObservationEvidence } = require("../../ai/observation-extractor");
const { controls, handleControl } = require("../../memory-commands");

// Every name a member shows up under in stored chat excerpts.
function namesOf(user, member) {
  return [member?.displayName, user?.globalName, user?.username].filter(Boolean);
}

// /memory show: one line per item with its support and when it was last
// confirmed, so a user can see WHY 西寶 thinks something and that it will
// fade if it stops being true.
function formatProfileItemsForShow(items, now = Date.now()) {
  const lines = ["\n📝 **人格摘要**"];
  let any = false;
  for (const f of PROFILE_FIELDS) {
    const live = (items[f.key] || []).filter((it) => !isItemStale(it, now));
    if (live.length === 0) continue;
    any = true;
    lines.push(`**${f.label}**`);
    for (const it of live) {
      const n = new Set((it.evidence || []).map((e) => e?.messageId).filter(Boolean)).size;
      const day = typeof it.lastSeenAt === "number" ? new Date(it.lastSeenAt).toISOString().slice(0, 10) : "?";
      const hedge = it.tentative ? "（或許）" : "";
      lines.push(`• ${hedge}${it.text}（${n} 則佐證，最後確認 ${day}）`);
    }
  }
  return any ? lines : [];
}

// The detail tier: the long tail behind the outline. Newest first, capped so
// the ephemeral reply stays under Discord's 2000-char limit.
const SHOW_DETAILS_MAX = 8;
const SHOW_DETAIL_TEXT_MAX = 50;

function formatDetailsForShow(details) {
  if (!Array.isArray(details) || details.length === 0) return [];
  const newest = [...details].sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));
  const lines = [`\n📚 **細節庫（${details.length} 條，聊到相關話題或問她記得什麼時才會翻）**`];
  for (const d of newest.slice(0, SHOW_DETAILS_MAX)) {
    const text = d.text.length > SHOW_DETAIL_TEXT_MAX ? `${d.text.slice(0, SHOW_DETAIL_TEXT_MAX)}…` : d.text;
    const n = new Set((d.evidence || []).map((e) => e?.messageId).filter(Boolean)).size;
    lines.push(`- ${text}（${n} 則）`);
  }
  if (details.length > SHOW_DETAILS_MAX) lines.push(`…還有 ${details.length - SHOW_DETAILS_MAX} 條`);
  return lines;
}

// Unconfirmed aliases are shown too (marked), so people can see what 西寶 is
// about to start calling them before it sticks.
function formatAliasesForShow(aliases, now = Date.now()) {
  if (!Array.isArray(aliases) || aliases.length === 0) return [];
  const parts = aliases.map((a) => {
    const n = new Set((a.evidence || []).map((e) => e?.messageId)).size;
    return `${a.alias}（${n} 則${isAliasConfirmed(a, now) ? "" : "，未確認"}）`;
  });
  return [`群友叫你：${parts.join("、")}`];
}

// Names the person told 西寶 not to use. Listed so they can see it stuck
// (and how to lift it).
function formatAliasDenialsForShow(denials) {
  if (!Array.isArray(denials) || denials.length === 0) return [];
  return [`你說過不要叫你：${denials.map((d) => d.alias).join("、")}（跟西寶說「叫我X就好」可以取消）`];
}

async function handleMemoryCommand(interaction) {
  if (!interaction.inGuild()) {
    await interaction.reply({
      content: "這個指令只能在伺服器裡使用。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const sub = interaction.options.getSubcommand();
  const guildId = interaction.guildId;

  if (controls.some(c => c.name === sub)) {
    return handleControl(interaction, sub, namesOf(interaction.user, interaction.member));
  }
  if (sub === "show" && !memoryPrefs.allowed(guildId, interaction.user.id)) {
    return interaction.reply({ content: "個人記憶已停用。", flags: MessageFlags.Ephemeral });
  }
  if (sub === "show") {
    const profile = getUserProfile(guildId, interaction.user.id);
    if (!profile) {
      await interaction.reply({
        content: "西寶目前對你還沒有任何記憶。多跟她聊聊吧！",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const lines = [`**西寶對你的記憶**`];
    lines.push(`暱稱：${profile.name || "未知"}`);
    lines.push(...formatAliasesForShow(profile.aliases));
    lines.push(...formatAliasDenialsForShow(profile.aliasDenials));

    if (profile.items) {
      lines.push(...formatProfileItemsForShow(profile.items));
    } else if (profile.profile) {
      lines.push(`\n📝 **人格摘要**\n${profile.profile}`);
    }

    lines.push(...formatDetailsForShow(detailsOf(profile)));

    const obs = profile.observations || [];
    if (obs.length > 0) {
      lines.push(`\n🔍 **待整理的觀察（${obs.length} 條）**`);
      for (const o of obs.slice(0, 10)) {
        const stability = isStableObservation(o) ? "" : "，未達穩定門檻";
        lines.push(
          `- ${o.text}（信心 ${o.confidence}，${describeObservationEvidence(o)}${stability}）`,
        );
      }
      if (obs.length > 10) lines.push(`…還有 ${obs.length - 10} 條`);
    }

    const pending = profile.pendingInteractions || [];
    if (pending.length > 0) {
      lines.push(`\n⏳ 待萃取互動：${pending.length} 筆`);
    }

    // Outline + detail tier + pending observations can outgrow one message.
    const content = lines.join("\n");
    await interaction.reply({
      content: content.length > 2000 ? `${content.slice(0, 1990)}\n…（截斷）` : content,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (sub === "forget-me") {
    const erased = eraseUserData(guildId, interaction.user.id, namesOf(interaction.user, interaction.member));
    if (erased.any) {
      console.log(`[memory] user=${interaction.user.id} guild=${guildId} self-deleted ${describeErasure(erased)}`);
      await interaction.reply({
        content: "已刪除西寶在這個伺服器對你的記憶、對話紀錄、活躍度統計與重複貼文紀錄。",
        flags: MessageFlags.Ephemeral,
      });
    } else {
      await interaction.reply({
        content: "西寶本來就沒有你的記憶。",
        flags: MessageFlags.Ephemeral,
      });
    }
    return;
  }

  if (sub === "forget-user") {
    const canManageGuild = interaction.member?.permissions?.has?.(
      PermissionsBitField.Flags.ManageGuild,
    );
    if (!canManageGuild) {
      await interaction.reply({
        content: "需要「管理伺服器」權限才能刪除別人的記憶。",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const target = interaction.options.getUser("user");
    const erased = eraseUserData(
      guildId,
      target.id,
      namesOf(target, interaction.options.getMember?.("user")),
    );
    if (erased.any) {
      console.log(`[memory] user=${target.id} guild=${guildId} deleted by admin=${interaction.user.id} ${describeErasure(erased)}`);
      await interaction.reply({
        content: `已刪除西寶在這個伺服器對 **${target.username}** 的記憶、對話紀錄、活躍度統計與重複貼文紀錄。`,
        flags: MessageFlags.Ephemeral,
      });
    } else {
      await interaction.reply({
        content: `西寶沒有 **${target.username}** 的記憶。`,
        flags: MessageFlags.Ephemeral,
      });
    }
    return;
  }

  if (sub === "guild") {
    const guildProfile = getGuildProfile(guildId);
    if (!guildProfile) {
      await interaction.reply({
        content: "西寶目前對這個群還沒有印象。多聊聊就會有了！",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const lines = [`**西寶對這個群的印象**`];
    const profileText = guildProfileTextOf(guildProfile);
    if (profileText) {
      lines.push(`\n📝 **群組摘要**\n${profileText}`);
    }

    const obs = guildProfile.observations || [];
    if (obs.length > 0) {
      lines.push(`\n🔍 **待整理的觀察（${obs.length} 條）**`);
      for (const o of obs.slice(0, 10)) {
        lines.push(`- ${o.text}（信心 ${o.confidence}）`);
      }
      if (obs.length > 10) lines.push(`…還有 ${obs.length - 10} 條`);
    }

    const pending = guildProfile.pendingContexts || [];
    if (pending.length > 0) {
      lines.push(`\n⏳ 待萃取上下文：${pending.length} 筆`);
    }

    if (!profileText && obs.length === 0 && pending.length === 0) {
      lines.push("還沒有任何資料，多聊聊就會有了！");
    }

    await interaction.reply({
      content: lines.join("\n"),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
}

module.exports = { handleMemoryCommand };
