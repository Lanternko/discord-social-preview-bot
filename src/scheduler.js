const cron = require("node-cron");
const {
  BOT_OWNER_IDS,
  EMOJI_TRUSTED_GUILD_IDS,
  RECAP_DEEPSEEK_MAX_TOKENS,
  STORY_MAX_TOKENS,
  STORY_QUIZ_RATE,
  STORY_POLL_RATE,
} = require("./config");
const { getAllSchedules, getScheduleById, updateSchedule } = require("./schedule-store");
const { getTierConfig } = require("./tier-config");
const { getGuildLanguage } = require("./language-store");
const { runInGuildLanguage } = require("./system-text");
const { trimDescription } = require("./utils");
const {
  AI_PROVIDER_CHAIN,
  RECAP_PROVIDER_CHAIN,
  STORY_PROVIDER_CHAIN,
  orderScheduledChainForPeak,
  runProviderChain,
} = require("./ai/chain");
const { recordAITurn } = require("./ai/memory");
const { screenPersonaReply } = require("./ai/meta-leak");
const { enforceTraditional } = require("./traditional");
const {
  buildEmojiMap,
  buildEmojiPromptBlock,
  resolveCustomEmojis,
} = require("./ai/emoji-resolver");
const {
  getFamiliarityRoster,
  buildFamiliarityBlock,
} = require("./familiarity");
const {
  fetchGuildMessages,
  buildRecapStats,
  buildRecapPrompt,
  buildRecapSources,
} = require("./daily-recap");
const { recordProvenance } = require("./message-provenance");
const {
  BEDTIME_LOOKBACK_MS,
  buildBedtimeStoryPrompt,
  markBedtimeStoryUsed,
  sanitizeBedtimeTitle,
  selectStoryIngredients,
} = require("./bedtime-story");
const { describeStoryImages } = require("./story-images");
const {
  QUIZ_EXTRA_TOKENS,
  formatStoryQuiz,
  parseStoryQuiz,
  reactQuizOptions,
} = require("./story-quiz");
const {
  POLL_EXTRA_TOKENS,
  addPollReactions,
  formatStoryPoll,
  parseStoryPoll,
} = require("./story-poll");
const { repairNames } = require("./name-repair");
const { STORY_MIN_REPLY_CHARS } = require("./ai/skills/story");

// ── Task types ──────────────────────────────────────────────────────────
// Static tasks have a `prompt` string; dynamic tasks have a `buildPrompt`
// async function that receives (channel, client) and returns a prompt string.
const TASK_TYPES = {
  bedtime_story: {
    label: "床邊故事",
    buildPrompt: async (channel, client, schedule) => {
      const guild = channel.guild;
      if (!guild) {
        console.warn("[bedtime-story] no guild for channel, falling back");
        return {
          prompt:
            "（系統提示：現在是睡前時間。請主動講一個短短的原創故事，有一個小轉折。自己決定場景和結尾，不要硬接到睡覺。）",
        };
      }

      const { messages, channelStats } = await fetchGuildMessages(
        guild,
        BEDTIME_LOOKBACK_MS,
      );
      const selection = selectStoryIngredients(messages, channelStats);
      await describeStoryImages(selection.ingredients);
      // One roll, quiz and poll are mutually exclusive: quiz first, then poll.
      const roll = Math.random();
      const built = buildBedtimeStoryPrompt({
        guildName: guild.name,
        schedule,
        selection,
        quiz: roll < STORY_QUIZ_RATE,
        poll: roll >= STORY_QUIZ_RATE && roll < STORY_QUIZ_RATE + STORY_POLL_RATE,
        language: getGuildLanguage(guild.id),
      });
      console.log(
        `[bedtime-story] guild=${guild.name} ingredients=${built.ingredientCount} scanned=${messages.length} quiz=${built.quiz} poll=${built.poll}`,
      );
      if (built.buffet?.length) {
        console.log(`[bedtime-story] buffet=${built.buffet.join(" | ")}`);
      }
      return {
        prompt: built.prompt,
        quiz: built.quiz,
        poll: built.poll,
        names: selection.ingredients.map((item) => item.authorName),
        sources: built.sources,
        onSuccess: () => markBedtimeStoryUsed(schedule, built.dateKey),
      };
    },
  },
  morning_greeting: {
    label: "早安問候",
    prompt:
      "（系統提示：現在是早上了。請主動跟大家說早安，簡短溫馨就好，可以聊聊今天的心情或天氣之類的。）",
  },
  daily_recap: {
    label: "今日回顧",
    pin: true,
    buildPrompt: async (channel, client) => {
      const guild = channel.guild;
      if (!guild) {
        console.warn("[daily-recap] no guild for channel, falling back");
        return "（系統提示：無法取得伺服器資訊。請用你的風格說今天的回顧出了點問題。）";
      }
      const { messages, channelStats } = await fetchGuildMessages(guild);
      const stats = buildRecapStats(messages);
      console.log(
        `[daily-recap] guild=${guild.name} stats: ${stats.totalMessages} msgs, ${stats.uniqueAuthors} authors, ${stats.topReacted.length} reacted, ${channelStats.length} active channels`,
      );
      return {
        prompt: buildRecapPrompt(stats, channelStats, guild.name),
        sources: buildRecapSources(stats),
      };
    },
  },
};

// Valid task type keys for external validation.
const VALID_TASK_TYPES = Object.keys(TASK_TYPES);

// ── Active cron jobs ────────────────────────────────────────────────────
// Map<scheduleId, cron.ScheduledTask>
const activeJobs = new Map();
const RECAP_PREGENERATE_MS = 60 * 1000;

function waitUntil(notBeforeMs, options = {}) {
  if (!Number.isFinite(notBeforeMs)) return Promise.resolve();
  const now = options.now || Date.now;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const delayMs = Math.max(0, notBeforeMs - now());
  return delayMs > 0 ? sleep(delayMs) : Promise.resolve();
}

async function sendAtOrAfter(channel, payload, notBeforeMs, options = {}) {
  await waitUntil(notBeforeMs, options);
  return channel.send(payload);
}

// ── Failure alert ───────────────────────────────────────────────────────
// A scheduled post that dies with the whole AI chain is otherwise invisible —
// nothing lands in the channel and only the log knows (搖E露營 missed its
// 晚安 story on 2026-11-02 and the user found out by its absence). DM the bot
// owners once per schedule per Taipei day so a dead key shows up the same day.
const notifiedFailures = new Set();

function taipeiDateKey(now = Date.now()) {
  return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// Turn the chain's per-provider failures into the owner-facing reason. The old
// alert always said "check your balance", which sent the owner to a topped-up
// DeepSeek dashboard when the real cause was a malformed prompt (2026-12-03).
const FAILURE_REASON = {
  auth: "金鑰被拒或餘額不足（401/402/403）",
  bad_request: "請求被拒（400，多半是 prompt 本身有問題）",
  rate_limit: "被限流（429）",
  server: "供應商忙碌或故障（5xx）",
  timeout: "逾時",
  network: "連線失敗",
  empty: "回空",
  cooling_down: "前一次失敗後冷卻中、被跳過",
};

function describeChainFailures(failures = []) {
  if (failures.length === 0) return "所有 AI 供應商都失敗了。";
  const parts = failures.map((f) => `${f.label}：${FAILURE_REASON[f.kind] || f.kind}`);
  const hint = failures.some((f) => f.kind === "auth")
    ? "請檢查該供應商的金鑰／餘額。"
    : failures.some((f) => f.kind === "cooling_down")
      ? "冷卻的原因要看更早的 log。"
      : "不是餘額問題。";
  return `所有 AI 供應商都失敗了（${parts.join("；")}）。${hint}`;
}

async function notifyOwnersOfFailure(client, schedule, channel, now = Date.now(), failures = []) {
  const dedupeKey = `${schedule.id}:${taipeiDateKey(now)}`;
  if (notifiedFailures.has(dedupeKey)) return;
  notifiedFailures.add(dedupeKey);

  const taskLabel = TASK_TYPES[schedule.taskType]?.label || "排程訊息";
  const where = `${channel?.guild?.name || schedule.guildId} #${channel?.name || schedule.channelId}`;
  const text =
    `⚠️ 西寶排程沒發出去：${where} 的「${taskLabel}」` +
    `（${String(schedule.hour).padStart(2, "0")}:${String(schedule.minute).padStart(2, "0")}）` +
    `${describeChainFailures(failures)}詳見 bot.log 的 \`chain exhausted\`。`;

  for (const ownerId of BOT_OWNER_IDS) {
    try {
      const owner = await client.users.fetch(ownerId);
      await owner.send(text);
    } catch (err) {
      console.warn(
        `[scheduler] owner alert failed owner=${ownerId} schedule=${schedule.id}: ${err.message}`,
      );
    }
  }
}

// ── Task execution ──────────────────────────────────────────────────────

// Pointers from the posts just sent back to what they were written from, so
// a reply to them days later can see the originals (src/message-provenance.js).
// A story and its quiz point at each other: arguing about the quiz needs the
// story, and a reply to the story may be about the quiz. The quiz goes first
// among the story's sources; ties in ranking keep that order.
function recordPostProvenance({ guildId, channelId, taskLabel, sent, sources, story, quizMsg, quizText }) {
  if (!sent?.id) return;
  const quizSource = quizMsg?.id
    ? [{ messageId: quizMsg.id, label: "故事後面附的閱讀測驗（含答案）", text: quizText }]
    : [];
  const postSources = [...quizSource, ...sources];
  if (postSources.length > 0) {
    recordProvenance(sent.id, { guildId, channelId, kind: taskLabel, sources: postSources });
  }
  if (quizMsg?.id) {
    recordProvenance(quizMsg.id, {
      guildId,
      channelId,
      kind: "閱讀測驗",
      sources: [{ messageId: sent.id, label: "出題根據的故事原文", text: story }],
    });
  }
}

async function executeScheduledTask(schedule, client, options = {}) {
  const { channelId, guildId, taskType, customPrompt } = schedule;

  const channel = client.channels.cache.get(channelId);
  if (!channel) {
    console.warn(
      `[scheduler] channel not found id=${channelId} schedule=${schedule.id}, skipping`,
    );
    return;
  }

  // Resolve prompt — dynamic builder → custom override → static predefined.
  const taskDef = TASK_TYPES[taskType];
  if (!taskDef && !customPrompt) {
    console.warn(
      `[scheduler] unknown task type=${taskType} schedule=${schedule.id}`,
    );
    return;
  }

  let prompt;
  let onSuccess;
  let wantsQuiz = false;
  let wantsPoll = false;
  let taskNames = [];
  let sources = [];
  if (taskDef && taskDef.buildPrompt) {
    const built = await taskDef.buildPrompt(channel, client, schedule);
    if (built && typeof built === "object" && !Array.isArray(built)) {
      prompt = built.prompt;
      onSuccess = built.onSuccess;
      wantsQuiz = Boolean(built.quiz);
      wantsPoll = Boolean(built.poll);
      taskNames = built.names || [];
      sources = built.sources || [];
    } else {
      prompt = built;
    }
  } else {
    prompt = customPrompt || (taskDef && taskDef.prompt);
  }

  if (!prompt) {
    console.warn(
      `[scheduler] empty prompt for schedule=${schedule.id}`,
    );
    return;
  }

  const providerChain = taskType === "daily_recap"
    ? orderScheduledChainForPeak(RECAP_PROVIDER_CHAIN)
    : taskType === "bedtime_story"
      ? orderScheduledChainForPeak(STORY_PROVIDER_CHAIN)
      : AI_PROVIDER_CHAIN;
  if (providerChain.length === 0) {
    console.warn("[scheduler] no AI providers, skipping scheduled task");
    return;
  }

  const tierConfig = getTierConfig(guildId);
  let persona = tierConfig.persona;
  const emojiMap = buildEmojiMap(client, guildId, EMOJI_TRUSTED_GUILD_IDS);
  persona += buildEmojiPromptBlock(emojiMap);

  // Append familiarity roster so 西寶 knows who's who, same as live replies.
  const roster = getFamiliarityRoster(guildId);
  if (roster.length > 0) {
    persona += buildFamiliarityBlock(roster);
  }

  const turns = [{ role: "user", content: prompt }];
  const maxTokens = taskType === "daily_recap"
    ? Math.max(tierConfig.maxTokens, RECAP_DEEPSEEK_MAX_TOKENS)
    : taskType === "bedtime_story"
      ? Math.max(tierConfig.maxTokens, STORY_MAX_TOKENS) +
        (wantsQuiz ? QUIZ_EXTRA_TOKENS : 0) +
        (wantsPoll ? POLL_EXTRA_TOKENS : 0)
      : tierConfig.maxTokens;
  if (taskType === "daily_recap") {
    console.log(
      `[daily-recap] promptChars=${prompt.length} personaChars=${persona.length} maxTokens=${maxTokens}`,
    );
  }

  const failures = [];
  try {
    const result = await runProviderChain(
      providerChain,
      turns,
      persona,
      maxTokens,
      { screen: screenPersonaReply, failures },
    );

    if (!result) {
      console.warn(
        `[scheduler] AI chain exhausted for schedule=${schedule.id}`,
      );
      await notifyOwnersOfFailure(client, schedule, channel, Date.now(), failures);
      return;
    }

    // Put back member names the model spelled with kana spliced in
    // (lインchien) — see src/name-repair.js. Before the quiz split so the
    // quiz gets the fix too.
    const names = [...roster.map((r) => r.name), ...taskNames];
    const repaired = enforceTraditional(repairNames(result.text, names), {
      language: getGuildLanguage(guildId),
      protect: names,
      label: result.provider.label,
    });
    // Split the quiz off BEFORE the length cap — capping first would cut the
    // quiz in half, or leave half a quiz glued to the story.
    // The poll marker is split off first (a poll night has no quiz block).
    const { story: afterPoll, poll } = taskType === "bedtime_story"
      ? parseStoryPoll(repaired)
      : { story: repaired, poll: null };
    const { story, quiz } = taskType === "bedtime_story"
      ? parseStoryQuiz(afterPoll)
      : { story: afterPoll, quiz: null };
    // A story (title + 150～300 字 + punctuation) overruns 入門's 300-char
    // reply cap, which cut it off mid-sentence. Same floor as the chat skill.
    const maxChars = taskType === "bedtime_story"
      ? Math.max(tierConfig.maxReplyChars, STORY_MIN_REPLY_CHARS)
      : tierConfig.maxReplyChars;
    const capped = trimDescription(story, maxChars);
    const titled = taskType === "bedtime_story"
      ? sanitizeBedtimeTitle(capped)
      : capped;
    const text = resolveCustomEmojis(titled, emojiMap);
    // Generation starts one minute early, but publication must never happen
    // before the user-configured wall-clock time. Awaiting a timer is
    // non-blocking; if generation ran long, waitUntil resolves immediately.
    const sent = await sendAtOrAfter(
      channel,
      { content: text },
      options.notBeforeMs,
      options,
    );
    const quizText = quiz ? formatStoryQuiz(quiz) : null;
    let quizMsg = null;
    if (quizText) {
      try {
        quizMsg = await channel.send({ content: quizText });
        await reactQuizOptions(quizMsg);
      } catch (quizErr) {
        console.warn(
          `[story-quiz] send failed schedule=${schedule.id}: ${quizErr.message}`,
        );
      }
    }
    const pollText = poll ? formatStoryPoll(poll) : null;
    if (pollText) {
      try {
        const pollMsg = await channel.send({ content: pollText });
        await addPollReactions(pollMsg);
      } catch (pollErr) {
        console.warn(
          `[story-poll] send failed schedule=${schedule.id}: ${pollErr.message}`,
        );
      }
    }
    if (wantsPoll) {
      console.log(`[story-poll] schedule=${schedule.id} posted=${Boolean(pollText)}`);
    }
    if (wantsQuiz) {
      console.log(`[story-quiz] schedule=${schedule.id} posted=${Boolean(quizText)}`);
    }

    const taskLabel = (taskDef && taskDef.label) || "排程訊息";
    recordPostProvenance({
      guildId,
      channelId,
      taskLabel,
      sent,
      sources,
      story: capped,
      quizMsg,
      quizText,
    });

    // Record this post into the channel's short-term memory so that when
    // someone @s or replies to 西寶 shortly after, she remembers having
    // posted it. TWO turns, not one: a bare assistant turn with no preceding
    // user turn — written in the recap/story register her chat persona says
    // she'd never use — reads to the model as a foreign blob, and she disowns
    // it as someone else's bait（「上面那個不是我寫的」, 2026-07-15 incident）.
    // The system-style user turn pins authorship. Its meta carries no userId,
    // so long-term memory extraction (observation-extractor guards on
    // `!userId`) never attributes it to a member. Store the UNRESOLVED
    // `capped` text (`:name:` form), same reasoning as ai/chain.js.
    recordAITurn(
      channelId,
      "user",
      `（系統：接下來這一則「${taskLabel}」是你自己按排程主動發到頻道的——是你本人發的，不是任何群友貼的。）`,
      tierConfig.memoryMaxTurns,
      { guildId },
    );
    // The quiz (answer included) rides along so she can tell whoever asks.
    const extraText = quizText || pollText;
    const remembered = extraText ? `${capped}\n\n${extraText}` : capped;
    recordAITurn(channelId, "assistant", remembered, tierConfig.memoryMaxTurns, {
      guildId,
      userId: client.user?.id,
      displayName: client.user?.username || "西寶",
    });

    if (typeof onSuccess === "function") {
      try {
        onSuccess({ text, sent });
      } catch (hookErr) {
        console.warn(
          `[scheduler] post-send hook failed schedule=${schedule.id}: ${hookErr.message}`,
        );
      }
    }
    console.log(
      `[scheduler] sent task=${taskType} schedule=${schedule.id} channel=${channelId} provider=${result.provider.label} len=${text.length}`,
    );

    // Pin the new message and unpin the previous one if the task type requests it.
    if (taskDef && taskDef.pin) {
      // Unpin previous recap message.
      if (schedule.lastPinnedMessageId) {
        try {
          const oldMsg = await channel.messages.fetch(schedule.lastPinnedMessageId);
          if (oldMsg && oldMsg.pinned) {
            await oldMsg.unpin();
            console.log(`[scheduler] unpinned old message=${schedule.lastPinnedMessageId}`);
          }
        } catch (unpinErr) {
          // Message might have been deleted or already unpinned — that's fine.
          console.log(`[scheduler] could not unpin old message=${schedule.lastPinnedMessageId}: ${unpinErr.message}`);
        }
      }

      // Pin new message.
      try {
        await sent.pin();
        updateSchedule(schedule.id, { lastPinnedMessageId: sent.id });
        console.log(`[scheduler] pinned new message=${sent.id}`);
      } catch (pinErr) {
        console.warn(`[scheduler] failed to pin message=${sent.id}: ${pinErr.message}`);
      }
    }
  } catch (err) {
    console.error(
      `[scheduler] failed schedule=${schedule.id}: ${err?.stack || err}`,
    );
  }
}

// ── Cron management ─────────────────────────────────────────────────────

function buildCronExpression(hour, minute) {
  return `${minute} ${hour} * * *`;
}

function subtractScheduleMinute(hour, minute) {
  const totalMinutes = (Number(hour) * 60 + Number(minute) - 1 + 24 * 60) % (24 * 60);
  return {
    hour: Math.floor(totalMinutes / 60),
    minute: totalMinutes % 60,
  };
}

function recapNotBeforeMs(taskContext, now = Date.now) {
  const scheduledStart = taskContext?.date;
  const startMs = scheduledStart instanceof Date && Number.isFinite(scheduledStart.getTime())
    ? scheduledStart.getTime()
    : now();
  return startMs + RECAP_PREGENERATE_MS;
}

function registerJob(schedule, client) {
  if (activeJobs.has(schedule.id)) {
    // Already registered — unregister first to avoid duplicates.
    unregisterJob(schedule.id);
  }

  const executionTime = schedule.taskType === "daily_recap"
    ? subtractScheduleMinute(schedule.hour, schedule.minute)
    : { hour: schedule.hour, minute: schedule.minute };
  const cronExpr = buildCronExpression(executionTime.hour, executionTime.minute);
  const tz = schedule.timezone || "Asia/Taipei";

  const task = cron.schedule(
    cronExpr,
    (taskContext) => {
      // Re-read the schedule from store in case it was disabled/removed
      // between registration and execution.
      const current = getScheduleById(schedule.id);
      if (!current || !current.enabled) {
        console.log(
          `[scheduler] skipping disabled/removed schedule=${schedule.id}`,
        );
        return;
      }
      const executionOptions = current.taskType === "daily_recap"
        ? { notBeforeMs: recapNotBeforeMs(taskContext) }
        : {};
      runInGuildLanguage(current.guildId, () =>
        executeScheduledTask(current, client, executionOptions),
      ).catch((err) => {
        console.error(
          `[scheduler] unhandled error schedule=${schedule.id}: ${err?.message || err}`,
        );
      });
    },
    { timezone: tz },
  );

  activeJobs.set(schedule.id, task);
}

function unregisterJob(id) {
  const job = activeJobs.get(id);
  if (job) {
    job.stop();
    activeJobs.delete(id);
  }
}

// ── Lifecycle ───────────────────────────────────────────────────────────

function startScheduler(client) {
  const schedules = getAllSchedules();
  let count = 0;
  for (const schedule of schedules) {
    if (!schedule.enabled) continue;
    registerJob(schedule, client);
    count++;
  }
  console.log(`[scheduler] loaded ${count} active schedule(s)`);
}

function stopScheduler() {
  for (const [id, job] of activeJobs) {
    job.stop();
  }
  activeJobs.clear();
}

module.exports = {
  RECAP_PREGENERATE_MS,
  TASK_TYPES,
  VALID_TASK_TYPES,
  startScheduler,
  stopScheduler,
  registerJob,
  unregisterJob,
  executeScheduledTask,
  buildCronExpression,
  subtractScheduleMinute,
  recapNotBeforeMs,
  waitUntil,
  sendAtOrAfter,
  notifyOwnersOfFailure,
  describeChainFailures,
};
