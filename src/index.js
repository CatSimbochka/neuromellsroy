const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Client, Events, GatewayIntentBits, AttachmentBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, EmbedBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { generateDependencyReport } = require('@discordjs/voice');
const config = require('./config');
const { registerCommands } = require('./deploy-commands');
const {
  joinVoice,
  leaveVoice,
  speakTextInVoice,
  speakReplyInVoice,
  speakChannelPhrase,
  speakMessageInVoice,
  askInVoice,
  speakRoastInVoice,
  runAiBattle,
  playSoundFile,
  playMp3Attachment,
  playRandomSound,
  announceAfkState,
  announceShutdownAndLeaveAll,
  handleVoiceStateUpdate,
  applyGuildVolume,
  stopVoicePlayback,
  startRadio,
  handleRadioButton,
} = require('./voice/voiceManager');
const {
  isCommandDisabled,
  activateListenOnce,
  toggleIgnoreUser,
  getGuildVolume,
  getGuildMode,
  setGuildMode,
  setCustomInstruction,
  buildEffectiveSystemPrompt,
  buildUserPanelPayload,
  registerUserPanel,
  refreshUserPanelIfPresent,
  getUserVoiceId,
  sendLogAndRefreshPanel,
  handlePanelInteraction,
  setUserVoiceId,
  isAdmin,
} = require('./voice/panel');
const { MODES } = require('./voice/modes');
const { getUserStats, incrementStat, getTopTitles, startMemeStatusScheduler } = require('./voice/stats');
const { listPresets, findPresetByNameOrId, savePreset, deletePreset } = require('./voice/presets');
const { askLLM, askLLMCustom, setSttEnabled } = require('./services/ai');
const { searchVoices, synthesizeSpeech } = require('./services/tts');
const { sendDiscordVoiceMessage } = require('./services/voiceMessage');
const { listSounds, findSound, SOUNDS_DIR } = require('./services/sounds');
const { getRadioTracks, formatDuration } = require('./services/radio');
const { VIDEO_MODELS, findModel, findImageModel, generateVideoWithWatermark, generateImage } = require('./services/video');

function resolvePythonBinary(rootDir) {
  if (process.env.PYTHON_BIN?.trim()) {
    return process.env.PYTHON_BIN.trim();
  }
  const candidates = [
    path.join(rootDir, '.venv', 'Scripts', 'python.exe'),
    path.join(rootDir, '.venv', 'bin', 'python'),
    path.join(rootDir, '.venv', 'bin', 'python3'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

function startLocalWhisperServer() {
  if (process.env.STT_ENABLED === 'false') {
    setSttEnabled(false);
    console.log('[STT] Local Whisper disabled by STT_ENABLED=false.');
    return null;
  }

  const rootDir = path.resolve(__dirname, '..');
  const pythonBin = resolvePythonBinary(rootDir);

  const proc = spawn(pythonBin, ['-u', path.join(rootDir, 'stt_server.py')], {
    cwd: rootDir,
    stdio: 'inherit',
  });

  proc.on('error', (err) => {
    setSttEnabled(false);
    console.error('[STT] Failed to start local Whisper server, STT disabled:', err.message);
  });

  proc.on('exit', (code) => {
    if (code && code !== 0) {
      setSttEnabled(false);
      console.log('[STT] Local Whisper disabled (Python dependencies missing).');
    }
  });

  const stopChild = () => {
    if (!proc.killed) {
      proc.kill();
    }
  };
  process.on('exit', stopChild);

  const gracefulShutdown = async () => {
    try {
      await announceShutdownAndLeaveAll();
    } catch {
      // ignore
    }
    stopChild();
    process.exit(0);
  };

  process.on('SIGINT', () => void gracefulShutdown());
  process.on('SIGTERM', () => void gracefulShutdown());

  return proc;
}

startLocalWhisperServer();

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

client.on(Events.Error, (err) => {
  console.error('[Discord Client Error]:', err);
});

process.on('unhandledRejection', (err) => {
  console.error('[Unhandled Rejection]:', err);
});

process.on('uncaughtException', (err) => {
  console.error('[Uncaught Exception]:', err);
});

const chatHistories = new Map();

function splitMessage(text, maxLength = 1950) {
  if (text.length <= maxLength) return [text];
  const chunks = [];
  for (let i = 0; i < text.length; i += maxLength) {
    chunks.push(text.slice(i, i + maxLength));
  }
  return chunks;
}

function buildPresetPickerPayload(filterType = 'all') {
  const items = listPresets(filterType);
  const typeLabel = {
    all: 'Все',
    voice: 'Голоса',
    phrase: 'Фразы (канал TTS)',
    tts: 'TTS (/tts)',
  }[filterType] || 'Все';

  const typeEmoji = {
    voice: '🎭',
    phrase: '🗣️',
    tts: '🔊',
  };

  const rowFilter = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId('preset_filter')
      .setPlaceholder(`Фильтр: ${typeLabel}`)
      .addOptions([
        { label: 'Все пресеты', value: 'all', default: filterType === 'all' },
        { label: '🎭 Голоса', value: 'voice', default: filterType === 'voice' },
        { label: '🗣️ Фразы (канал TTS)', value: 'phrase', default: filterType === 'phrase' },
        { label: '🔊 TTS (/tts)', value: 'tts', default: filterType === 'tts' },
      ])
  );

  const components = [rowFilter];

  if (items.length > 0) {
    const shown = items.slice(0, 25);
    const rowPick = new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId('preset_run')
        .setPlaceholder('Выбери пресет для запуска...')
        .addOptions(
          shown.map((p) => ({
            label: `${typeEmoji[p.type] || '📌'} ${p.name}`.slice(0, 100),
            description: p.value.slice(0, 100),
            value: p.id,
          }))
        )
    );
    components.push(rowPick);
  }

  return {
    content: items.length > 0
      ? `📌 **Пресеты (${typeLabel}):** найдено **${items.length}**`
      : `📌 **Пресеты (${typeLabel}):** пока пусто. Сохрани через \`/preset_save\`.`,
    components,
  };
}

async function executePreset(interaction, preset) {
  if (preset.type === 'voice') {
    const saved = setUserVoiceId(interaction.user.id, preset.value);
    await interaction.reply({
      content: `🎭 Голос из пресета **${preset.name}** установлен для TTS-канала: \`${saved}\` (команда \`/tts\` всегда говорит Меллстроем).`,
      ephemeral: true,
    });
    return;
  }

  if (preset.type === 'phrase') {
    await speakChannelPhrase(interaction, preset.value);
    return;
  }

  if (preset.type === 'tts') {
    await speakTextInVoice(interaction, preset.value, preset.mood || 'neutral');
  }
}

function buildProfileEmbed(user, guild) {
  const member = guild?.members.cache.get(user.id);
  const displayName = member?.displayName || user.globalName || user.username;
  const st = getUserStats(user.id);
  const voiceId = getUserVoiceId(user.id);
  const { pofigistId, favoriteId } = getTopTitles();

  const titles = [];
  if (pofigistId === user.id) titles.push('🛋️ **Главный пофигист сервера**');
  if (favoriteId === user.id) titles.push('💖 **Любимчик Меллстроя**');

  return new EmbedBuilder()
    .setTitle(`📊 Профиль: ${displayName}`)
    .setThumbnail(user.displayAvatarURL({ size: 256 }))
    .setColor(0x5865f2)
    .addFields(
      { name: '🎭 Мемный статус (раз в 30 мин)', value: st.memeStatus || 'Обычный чилловый чел', inline: false },
      ...(titles.length > 0 ? [{ name: '🏆 Звания', value: titles.join('\n'), inline: false }] : []),
      { name: '🗣️ Голос в TTS-канале', value: voiceId ? `\`${voiceId}\`` : 'Меллстрой (по умолчанию)', inline: false },
      { name: '⏱️ Минут в войсе', value: String(st.voiceMinutes || 0), inline: true },
      { name: '🎙️ Фраз в войсе', value: String(st.voiceCount || 0), inline: true },
      { name: '🔊 Озвучек (/tts + канал)', value: String(st.ttsCount || 0), inline: true },
      { name: '💬 Запросов к ИИ / В чате', value: `${st.aiCount || 0} / ${st.chatCount || 0}`, inline: true },
      { name: '🎬 Видео / Картинок', value: String(st.mediaCount || 0), inline: true }
    );
}

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`Logged in as ${readyClient.user.tag}`);
  console.log(generateDependencyReport());
  try {
    await registerCommands();
  } catch (err) {
    console.error('Failed to auto-register slash commands:', err);
  }
  await sendLogAndRefreshPanel(readyClient, config.discord.guildId, []);
  startMemeStatusScheduler(askLLMCustom);
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isAutocomplete()) {
    if (interaction.commandName === 'radio') {
      const focused = interaction.options.getFocused().toLowerCase();
      try {
        const tracks = await getRadioTracks();
        const filtered = tracks
          .filter(
            (t) =>
              t.title.toLowerCase().includes(focused) ||
              String(t.slug).toLowerCase().includes(focused)
          )
          .slice(0, 25);
        await interaction
          .respond(
            filtered.map((t) => ({
              name: `${t.title} (${formatDuration(t.dur)})`.slice(0, 100),
              value: String(t.slug),
            }))
          )
          .catch(() => {});
      } catch {
        await interaction.respond([]).catch(() => {});
      }
      return;
    }
    if (interaction.commandName === 'video') {
      const focused = interaction.options.getFocused().toLowerCase();
      const filtered = VIDEO_MODELS.filter(
        (m) => m.name.toLowerCase().includes(focused) || m.id.toLowerCase().includes(focused)
      ).slice(0, 25);
      await interaction.respond(filtered.map((m) => ({ name: m.name, value: m.id }))).catch(() => {});
    } else if (interaction.commandName === 'preset' || interaction.commandName === 'preset_delete') {
      const focused = interaction.options.getFocused().toLowerCase();
      const filterType = interaction.commandName === 'preset'
        ? (interaction.options.getString('filter') || 'all')
        : 'all';
      const typeEmoji = { voice: '🎭', phrase: '🗣️', tts: '🔊' };
      const filtered = listPresets(filterType)
        .filter((p) => p.name.toLowerCase().includes(focused))
        .slice(0, 25);
      await interaction
        .respond(filtered.map((p) => ({ name: `${typeEmoji[p.type] || ''} ${p.name}`.trim(), value: p.id })))
        .catch(() => {});
    } else if (interaction.commandName === 'sound') {
      const focused = interaction.options.getFocused().toLowerCase();
      const filtered = listSounds()
        .filter((s) => s.name.toLowerCase().includes(focused))
        .slice(0, 25);
      await interaction.respond(filtered.map((s) => ({ name: s.name, value: s.name }))).catch(() => {});
    } else if (interaction.commandName === 'mode') {
      const focused = interaction.options.getFocused().toLowerCase();
      const filtered = MODES.filter(
        (m) => m.name.toLowerCase().includes(focused) || m.id.toLowerCase().includes(focused)
      ).slice(0, 25);
      await interaction
        .respond(filtered.map((m) => ({ name: `${m.emoji} ${m.name}`, value: m.id })))
        .catch(() => {});
    }
    return;
  }

  if (interaction.isMessageContextMenuCommand() && interaction.commandName === 'Сохранить в пресет') {
    const msgText = (interaction.targetMessage.content || '').trim().slice(0, 500);
    const modal = new ModalBuilder()
      .setCustomId('modal_ctx_save_preset')
      .setTitle('Сохранить сообщение в пресет');

    modal.addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('input_preset_name')
          .setLabel('Название пресета')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(60)
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('input_preset_type')
          .setLabel('Тип: phrase (канал TTS), tts (/tts), voice')
          .setStyle(TextInputStyle.Short)
          .setValue('phrase')
          .setRequired(true)
          .setMaxLength(16)
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('input_preset_value')
          .setLabel('Текст фразы (или Fish Audio voice_id)')
          .setStyle(TextInputStyle.Paragraph)
          .setValue(msgText || ' ')
          .setRequired(true)
          .setMaxLength(500)
      )
    );

    await interaction.showModal(modal);
    return;
  }

  if (interaction.isModalSubmit()) {
    const guildId = interaction.guildId;
    try {
      if (interaction.customId === 'modal_quick_tts') {
        if (isCommandDisabled(guildId, 'tts')) {
          await interaction.reply({ content: '⛔ Команда `/tts` отключена в панели управления.', ephemeral: true });
          return;
        }
        const text = interaction.fields.getTextInputValue('input_text');
        await speakTextInVoice(interaction, text);
        return;
      }

      if (interaction.customId === 'modal_quick_say') {
        if (isCommandDisabled(guildId, 'say')) {
          await interaction.reply({ content: '⛔ Команда `/say` отключена в панели управления.', ephemeral: true });
          return;
        }
        const question = interaction.fields.getTextInputValue('input_text');
        await askInVoice(interaction, question);
        return;
      }

      if (interaction.customId === 'modal_admin_set_voice') {
        if (!isAdmin(interaction)) {
          await interaction.reply({ content: '⛔ Только администратор может менять голос другим пользователям.', ephemeral: true });
          return;
        }
        const rawUser = interaction.fields.getTextInputValue('input_user_id');
        const targetId = (rawUser.match(/\d{15,25}/) || [])[0];
        if (!targetId) {
          await interaction.reply({ content: 'Не удалось распознать ID пользователя Discord.', ephemeral: true });
          return;
        }
        const rawVoice = interaction.fields.getTextInputValue('input_voice_id');
        const saved = setUserVoiceId(targetId, rawVoice);
        await interaction.reply({
          content: saved
            ? `✅ Голос для <@${targetId}> изменён на \`${saved}\`.`
            : `✅ Голос для <@${targetId}> сброшен на Меллстроя (по умолчанию).`,
          ephemeral: true,
        });
        void sendLogAndRefreshPanel(client, guildId, [
          `🎭 **[Админ сменил голос]** <@${interaction.user.id}> → <@${targetId}>: ${saved ? `\`${saved}\`` : 'Меллстрой (по умолчанию)'}`,
        ]);
        return;
      }

      if (interaction.customId === 'modal_ctx_save_preset') {
        const name = interaction.fields.getTextInputValue('input_preset_name').trim();
        const rawType = interaction.fields.getTextInputValue('input_preset_type').trim().toLowerCase();
        const value = interaction.fields.getTextInputValue('input_preset_value').trim();
        const type = rawType === 'tts' || rawType === 'voice' ? rawType : 'phrase';

        const entry = savePreset({
          type,
          name,
          value,
          mood: 'neutral',
          authorId: interaction.user.id,
        });
        const labelMap = { voice: 'Голос', phrase: 'Фраза (канал TTS)', tts: 'TTS (/tts)' };
        await interaction.reply({
          content: `✅ Пресет сохранён: **${entry.name}** (${labelMap[entry.type]}) → \`${entry.value}\``,
          ephemeral: true,
        });
        return;
      }

      if (interaction.customId === 'modal_admin_bot_status') {
        if (!isAdmin(interaction)) {
          await interaction.reply({ content: '⛔ Только администратор может менять статус бота.', ephemeral: true });
          return;
        }
        const statusText = interaction.fields.getTextInputValue('input_status_text').trim();
        const avatarUrl = interaction.fields.getTextInputValue('input_avatar_url').trim();

        const changes = [];
        if (statusText) {
          client.user.setActivity(statusText);
          changes.push(`статус: \`${statusText}\``);
        }
        if (avatarUrl) {
          await client.user.setAvatar(avatarUrl);
          changes.push('аватарка обновлена');
        }

        await interaction.reply({
          content: changes.length > 0 ? `✅ Обновлено: ${changes.join(', ')}.` : 'Ничего не указано.',
          ephemeral: true,
        });
        return;
      }

      if (interaction.customId === 'modal_quick_ask') {
        if (isCommandDisabled(guildId, 'ask')) {
          await interaction.reply({ content: '⛔ Команда `/ask` отключена в панели управления.', ephemeral: true });
          return;
        }
        const question = interaction.fields.getTextInputValue('input_text');
        await interaction.deferReply();
        const key = guildId || interaction.user.id;
        const history = chatHistories.get(key) || [];
        const answer = await askLLMCustom(buildEffectiveSystemPrompt(guildId), question, history, 400);
        incrementStat(interaction.user.id, 'aiCount');
        history.push({ role: 'user', content: question });
        history.push({ role: 'assistant', content: answer });
        if (history.length > 10) history.splice(0, history.length - 10);
        chatHistories.set(key, history);
        const parts = splitMessage(answer);
        await interaction.editReply(parts[0]);
        for (let i = 1; i < parts.length; i++) await interaction.followUp(parts[i]);
        return;
      }
    } catch (err) {
      console.error(`Modal error (${interaction.customId}):`, err);
      void sendLogAndRefreshPanel(client, guildId, [
        `❌ **[Ошибка ${interaction.customId}]** <@${interaction.user.id}>`,
        `> \`${err.message || err}\``,
      ]);
      const msg = `Ошибка: ${err.message || 'что-то пошло не так'}`;
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(msg).catch(() => {});
      } else {
        await interaction.reply({ content: msg, ephemeral: true }).catch(() => {});
      }
    }
    return;
  }

  if (interaction.isButton()) {
    const guildId = interaction.guildId;
    if (interaction.customId.startsWith('radio_')) {
      await handleRadioButton(interaction);
      return;
    }
    if (interaction.customId === 'mention_speak_voice') {
      const text = interaction.message?.content?.trim();
      if (!text) {
        await interaction.reply({ content: '❌ Не найден текст для озвучки.', ephemeral: true });
        return;
      }
      await interaction.deferReply({ ephemeral: true });
      try {
        const mode = getGuildMode(guildId);
        const queued = await speakReplyInVoice(
          interaction.guild,
          interaction.member?.voice?.channel,
          text,
          mode.ttsMood
        );
        if (!queued) {
          await interaction.editReply('❌ Зайди в голосовой канал, чтобы я воспроизвёл ответ.');
          return;
        }
        await interaction.editReply('🔊 Озвучиваю в голосовом канале...');
      } catch (err) {
        console.error('Mention speak button error:', err);
        await interaction.editReply(`❌ Ошибка озвучки: ${err.message || err}`).catch(() => {});
      }
      return;
    }
    if (interaction.customId === 'panel_quick_voice') {
      if (isCommandDisabled(guildId, 'voice')) {
        await interaction.reply({ content: '⛔ Команда `/voice` отключена в панели управления.', ephemeral: true });
        return;
      }
      await joinVoice(interaction);
      return;
    }
    if (interaction.customId === 'panel_quick_leave') {
      if (isCommandDisabled(guildId, 'leave')) {
        await interaction.reply({ content: '⛔ Команда `/leave` отключена в панели управления.', ephemeral: true });
        return;
      }
      const left = leaveVoice(guildId);
      await interaction.reply({
        content: left ? 'Вышел из голосового канала.' : 'Я сейчас не в голосовом канале.',
        ephemeral: true,
      });
      return;
    }
    if (interaction.customId === 'panel_quick_stop') {
      if (isCommandDisabled(guildId, 'stop')) {
        await interaction.reply({ content: '⛔ Команда `/stop` отключена в панели управления.', ephemeral: true });
        return;
      }
      const stopped = stopVoicePlayback(guildId);
      await interaction.reply({
        content: stopped ? 'Озвучивание остановлено.' : 'Я сейчас не в голосовом канале.',
        ephemeral: true,
      });
      return;
    }
    if (interaction.customId === 'panel_user_profile') {
      await interaction.reply({
        embeds: [buildProfileEmbed(interaction.user, interaction.guild)],
        ephemeral: true,
      });
      return;
    }
    if (interaction.customId === 'panel_random_sound') {
      await playRandomSound(interaction);
      return;
    }
    if (interaction.customId === 'panel_user_afk') {
      await announceAfkState(interaction, true);
      return;
    }
    if (interaction.customId === 'panel_user_back') {
      await announceAfkState(interaction, false);
      return;
    }
    if (interaction.customId === 'panel_toggle_ignore_me') {
      const ignored = toggleIgnoreUser(guildId, interaction.user.id);
      await interaction.reply({
        content: ignored
          ? '🔇 Бот больше **не слушает** твой голос в войсе (нажми кнопку ещё раз, чтобы включить обратно).'
          : '🔊 Бот снова **слушает** твой голос в войсе!',
        ephemeral: true,
      });
      return;
    }
    if (interaction.customId === 'panel_listen_once') {
      activateListenOnce(guildId, interaction.user.id);
      await interaction.reply({
        content: '🎙️ Слушаю **только тебя** на 1 фразу! После того как скажешь, автоматически включится режим **«Не слушать никого»**.',
        ephemeral: true,
      });
      void sendLogAndRefreshPanel(client, guildId, [
        `🎯 **[Слушать 1 раз]** <@${interaction.user.id}> активировал прослушивание на 1 фразу`,
      ]);
      return;
    }
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'select_my_voice') {
    const voiceId = interaction.values[0];
    const saved = setUserVoiceId(interaction.user.id, voiceId);
    await interaction.reply({
      content: `✅ Твой голос для TTS-канала установлен: \`${saved}\` (команда \`/tts\` всегда говорит Меллстроем).`,
      ephemeral: true,
    });
    return;
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'preset_filter') {
    const filterType = interaction.values[0];
    await interaction.update(buildPresetPickerPayload(filterType));
    return;
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'preset_run') {
    const presetId = interaction.values[0];
    const preset = findPresetByNameOrId(presetId, 'all');
    if (!preset) {
      await interaction.reply({ content: 'Пресет не найден (возможно, был удалён).', ephemeral: true });
      return;
    }
    await executePreset(interaction, preset);
    return;
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'select_bot_mode') {
    const guildId = interaction.guildId || config.discord.guildId;
    const mode = setGuildMode(guildId, interaction.values[0]);
    await interaction.reply({
      content: `🎭 Режим переключён на: ${mode.emoji} **${mode.name}**`,
      ephemeral: true,
    });
    void sendLogAndRefreshPanel(client, guildId, [
      `🎭 **[Смена режима]** <@${interaction.user.id}> → ${mode.emoji} **${mode.name}**`,
    ]);
    return;
  }

  if (interaction.isButton() || interaction.isAnySelectMenu()) {
    try {
      const handled = await handlePanelInteraction(interaction);
      if (handled && interaction.isButton() && interaction.customId === 'panel_cycle_volume') {
        applyGuildVolume(interaction.guildId || config.discord.guildId, getGuildVolume(interaction.guildId || config.discord.guildId));
      }
    } catch (err) {
      console.error('Panel interaction error:', err);
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return;

  if (isCommandDisabled(interaction.guildId, interaction.commandName)) {
    await interaction.reply({
      content: `⛔ Команда \`/${interaction.commandName}\` сейчас отключена в панели управления.`,
      ephemeral: true,
    });
    return;
  }

  try {
    if (interaction.commandName === 'voice') {
      await joinVoice(interaction);
      return;
    }

    if (interaction.commandName === 'leave') {
      const left = leaveVoice(interaction.guildId);
      await interaction.reply({
        content: left ? 'Вышел из голосового канала.' : 'Я сейчас не в голосовом канале.',
        ephemeral: !left,
      });
      return;
    }

    if (interaction.commandName === 'tts') {
      const text = interaction.options.getString('text', true);
      const mood = interaction.options.getString('mood') || 'neutral';
      await speakTextInVoice(interaction, text, mood);
      return;
    }

    if (interaction.commandName === 'say') {
      const question = interaction.options.getString('question', true);
      await askInVoice(interaction, question);
      return;
    }

    if (interaction.commandName === 'stop') {
      const stopped = stopVoicePlayback(interaction.guildId);
      await interaction.reply({
        content: stopped ? 'Озвучивание остановлено.' : 'Я сейчас не в голосовом канале.',
        ephemeral: true,
      });
      return;
    }

    if (interaction.commandName === 'radio') {
      const focused = interaction.options.getFocused().toLowerCase();
      try {
        const tracks = await getRadioTracks();
        const filtered = tracks
          .filter(
            (t) =>
              t.title.toLowerCase().includes(focused) ||
              String(t.slug).toLowerCase().includes(focused)
          )
          .slice(0, 25);
        await interaction
          .respond(
            filtered.map((t) => ({
              name: `${t.title} (${formatDuration(t.dur)})`.slice(0, 100),
              value: String(t.slug),
            }))
          )
          .catch(() => {});
      } catch {
        await interaction.respond([]).catch(() => {});
      }
      return;
    }
    if (interaction.commandName === 'video') {
      const rawModel = interaction.options.getString('model', true);
      const model = findModel(rawModel);
      if (!model) {
        await interaction.reply({
          content: `Модель \`${rawModel}\` не найдена. Выбери модель из автодополнения.`,
          ephemeral: true,
        });
        return;
      }

      const prompt = interaction.options.getString('prompt', true);
      const attachment = interaction.options.getAttachment('image');
      const duration = interaction.options.getInteger('duration') || 5;
      const quality = interaction.options.getString('quality') || '720P';
      const aspectRatio = interaction.options.getString('aspect_ratio') || '16:9';

      if (attachment && !attachment.contentType?.startsWith('image/')) {
        await interaction.reply({
          content: 'Референс должен быть изображением!',
          ephemeral: true,
        });
        return;
      }

      await interaction.deferReply();
      await interaction.editReply(`⏳ Генерирую видео на **${model.name}**...`);

      let lastPct = -1;
      const videoBuffer = await generateVideoWithWatermark({
        prompt,
        modelId: model.id,
        imageUrl: attachment?.url || null,
        duration,
        quality,
        aspectRatio,
        onProgress: (pct) => {
          if (pct > 0 && pct !== lastPct && pct - lastPct >= 15) {
            lastPct = pct;
            void interaction.editReply(`⏳ Генерирую видео на **${model.name}** (${pct}%)...`).catch(() => {});
          }
        },
      });

      const file = new AttachmentBuilder(videoBuffer, { name: 'mellstroy_video.mp4' });
      incrementStat(interaction.user.id, 'mediaCount');
      await interaction.editReply({
        content: `🎬 **${model.name}** (${duration}с, ${quality}, ${aspectRatio})\n> ${prompt}`,
        files: [file],
      });

      void sendLogAndRefreshPanel(client, interaction.guildId, [
        `🎬 **[/video]** <@${interaction.user.id}> (${model.name})`,
        `> **Промпт:** ${prompt}${attachment ? `\n> **Референс:** ${attachment.url}` : ''}`,
      ]);
      return;
    }

    if (interaction.commandName === 'image') {
      const rawModel = interaction.options.getString('model', true);
      const model = findImageModel(rawModel);
      if (!model) {
        await interaction.reply({
          content: `Модель \`${rawModel}\` не найдена.`,
          ephemeral: true,
        });
        return;
      }

      const prompt = interaction.options.getString('prompt', true);
      const quality = interaction.options.getString('quality') || '2K';
      const aspectRatio = interaction.options.getString('aspect_ratio') || '1:1';
      const attachment = interaction.options.getAttachment('image');

      if (attachment && !attachment.contentType?.startsWith('image/')) {
        await interaction.reply({
          content: 'Референс должен быть изображением!',
          ephemeral: true,
        });
        return;
      }

      await interaction.deferReply();
      await interaction.editReply(`⏳ Генерирую изображение на **${model.name}**...`);

      const imgBuffer = await generateImage({
        prompt,
        modelId: model.id,
        imageUrl: attachment?.url || null,
        quality,
        aspectRatio,
      });

      const file = new AttachmentBuilder(imgBuffer, { name: 'image.png' });
      incrementStat(interaction.user.id, 'mediaCount');
      await interaction.editReply({
        content: `🖼️ **${model.name}** (${quality}, ${aspectRatio})\n> ${prompt}`,
        files: [file],
      });

      void sendLogAndRefreshPanel(client, interaction.guildId, [
        `🖼️ **[/image]** <@${interaction.user.id}> (${model.name})`,
        `> **Промпт:** ${prompt}${attachment ? `\n> **Референс:** ${attachment.url}` : ''}`,
      ]);
      return;
    }

    if (interaction.commandName === 'itsme') {
      const voiceId = interaction.options.getString('voice_id', true);
      const saved = setUserVoiceId(interaction.user.id, voiceId);
      await interaction.reply({
        content: saved
          ? `✅ Твой голос для TTS-канала установлен: \`${saved}\` (команда \`/tts\` всегда говорит голосом Меллстроя).`
          : '✅ Твой голос для TTS-канала сброшен на Меллстроя (по умолчанию).',
        ephemeral: true,
      });
      return;
    }

    if (interaction.commandName === 'help') {
      const helpText = [
        '🤖 **Команды бота NeuroMellstroy**',
        '',
        '🎙️ **Голосовой канал:**',
        '• `/voice` — зайти в твой голосовой канал, слушать речь и отвечать голосом Меллстроя',
        '• `/leave` — выйти из голосового канала',
        '• `/stop` — экстренно остановить текущее озвучивание и очистить очередь',
        '',
        '🗣️ **Озвучка и общение:**',
        '• `/tts text:<текст> [mood]` — озвучить твой текст голосом Меллстроя (`Обычный`, `Злой`, `Добрый`)',
        '• `/say question:<вопрос>` — задать вопрос нейросети, ответ прозвучит только в войсе',
        '• `/ask question:<вопрос>` — задать вопрос нейросети с ответом в чате',
        '• `/itsme voice_id:<id>` — задать свой голос из Fish Audio для сообщений в TTS-канале (`default` — сброс на Меллстроя)',
        '• `/voices query:<запрос>` — поиск голосов в Fish Audio прямо из Discord',
        '• `/preset_save` / `/preset` / `/preset_delete` — сохранённые голоса и фразы с фильтром (`Голоса`, `Фразы`, `TTS`)',
        '',
        '🎬 **Генерация медиа:**',
        '• `/video model prompt [image] [duration] [quality] [aspect_ratio]` — сгенерировать видео с бегающей ватермаркой «Блогер Меллстрой»',
        '• `/image model prompt [quality] [aspect_ratio] [image]` — сгенерировать изображение',
        '',
        '🔥 **Прожарка и шоу:**',
        '• `/roast user [topic]` — жёсткая прожарка участника голосом Меллстроя',
        '• `/roast_img image [comment]` — прожарка картинки или мема голосом Меллстроя',
        '• `/battle_ai topic [rounds]` — битва нейросетей в войсе (Toly Summer vs Меллстрой)',
        '• `/diss user [reason]` — злой дисс/рэп на участника в войсе',
        '• `/judge user1 user2 dispute` — суд Меллстроя с приговором в войсе',
        '• `/sound name` — воспроизвести звук из `assets/sounds/`',
        '• `/mp3 file` — воспроизвести прикреплённый MP3-файл в войсе',
        '• `/mode name` — выбрать режим характера бота (23 режима)',
        '• `/instruct text` — задать дополнительную задачу поверх основной инструкции из `.env`',
        '• `/panel` — отправить пользовательскую панель управления без админ-кнопок',
        '• `/profile [user]` — профиль и статистика пользователя',
        '• `/ping` — проверить задержку и статус всех API',
      ].join('\n');

      await interaction.reply({ content: helpText, ephemeral: true });
      return;
    }

    if (interaction.commandName === 'roast') {
      const targetUser = interaction.options.getUser('user', true);
      const topic = interaction.options.getString('topic');
      const member = interaction.guild?.members.cache.get(targetUser.id);
      const displayName = member?.displayName || targetUser.globalName || targetUser.username;

      const promptText =
        `Жёстко, смешно и максимально злобно прожарь участника Discord с ником "${displayName}".` +
        (topic ? ` Повод/контекст: ${topic}.` : '');

      await speakRoastInVoice(interaction, {
        promptText,
        logTitle: '🔥 **[/roast]**',
        logTarget: `<@${targetUser.id}>`,
      });
      return;
    }

    if (interaction.commandName === 'roast_img') {
      const attachment = interaction.options.getAttachment('image', true);
      if (!attachment.contentType?.startsWith('image/')) {
        await interaction.reply({
          content: 'Нужно прикрепить именно изображение!',
          ephemeral: true,
        });
        return;
      }

      const comment = interaction.options.getString('comment');
      const promptText =
        'Посмотри на эту картинку и жёстко, смешно, максимально злобно прожарь то, что на ней изображено.' +
        (comment ? ` Комментарий пользователя: ${comment}` : '');

      await speakRoastInVoice(interaction, {
        promptText,
        imageUrl: attachment.url,
        logTitle: '🖼️🔥 **[/roast_img]**',
        logTarget: attachment.url,
      });
      return;
    }

    if (interaction.commandName === 'voices') {
      const query = interaction.options.getString('query', true);
      await interaction.deferReply({ ephemeral: true });

      const { total, items } = await searchVoices(query, 10);
      if (items.length === 0) {
        await interaction.editReply(`По запросу **«${query}»** голоса не найдены.`);
        return;
      }

      const lines = items.map(
        (v, idx) =>
          `**${idx + 1}. ${v.title}**${v.languages ? ` (${v.languages})` : ''} — \`${v.id}\` (${v.uses} исп.)`
      );

      const selectMenu = new StringSelectMenuBuilder()
        .setCustomId('select_my_voice')
        .setPlaceholder('Выбери голос, чтобы сразу поставить себе (/itsme)')
        .addOptions(
          items.map((v) => ({
            label: v.title.slice(0, 100),
            description: `${v.id}${v.languages ? ` • ${v.languages}` : ''}`.slice(0, 100),
            value: v.id,
          }))
        );

      await interaction.editReply({
        content: `🔎 Найдено всего: **${total}** (показаны топ-${items.length} по запросу **«${query}»**):\n\n${lines.join('\n')}`,
        components: [new ActionRowBuilder().addComponents(selectMenu)],
      });
      return;
    }

    if (interaction.commandName === 'preset_save') {
      const type = interaction.options.getString('type', true);
      const name = interaction.options.getString('name', true);
      const value = interaction.options.getString('value', true);
      const mood = interaction.options.getString('mood') || 'neutral';

      const entry = savePreset({
        type,
        name,
        value,
        mood,
        authorId: interaction.user.id,
      });

      const labelMap = { voice: 'Голос', phrase: 'Фраза (канал TTS)', tts: 'TTS (/tts)' };
      await interaction.reply({
        content: `✅ Пресет сохранён: **${entry.name}** (${labelMap[entry.type]}) → \`${entry.value}\``,
        ephemeral: true,
      });
      return;
    }

    if (interaction.commandName === 'preset') {
      const filterType = interaction.options.getString('filter') || 'all';
      const name = interaction.options.getString('name');

      if (name) {
        const preset = findPresetByNameOrId(name, filterType);
        if (!preset) {
          await interaction.reply({
            content: `Пресет \`${name}\` не найден.`,
            ephemeral: true,
          });
          return;
        }
        await executePreset(interaction, preset);
        return;
      }

      await interaction.reply({
        ...buildPresetPickerPayload(filterType),
        ephemeral: true,
      });
      return;
    }

    if (interaction.commandName === 'preset_delete') {
      const name = interaction.options.getString('name', true);
      const removed = deletePreset(name);
      await interaction.reply({
        content: removed
          ? `🗑️ Пресет **${removed.name}** удалён.`
          : `Пресет \`${name}\` не найден.`,
        ephemeral: true,
      });
      return;
    }

    if (interaction.commandName === 'battle_ai') {
      const topic = interaction.options.getString('topic', true);
      const rounds = interaction.options.getInteger('rounds') || 3;
      await runAiBattle(interaction, topic, rounds);
      return;
    }

    if (interaction.commandName === 'diss') {
      const targetUser = interaction.options.getUser('user', true);
      const reason = interaction.options.getString('reason');
      const member = interaction.guild?.members.cache.get(targetUser.id);
      const displayName = member?.displayName || targetUser.globalName || targetUser.username;

      const promptText =
        `Напиши короткий злой рэп-дисс (4–6 коротких ритмичных строк с матом) на участника "${displayName}" в стиле Меллстроя.` +
        (reason ? ` Повод: ${reason}.` : '');

      await speakRoastInVoice(interaction, {
        promptText,
        logTitle: '🎤🔥 **[/diss]**',
        logTarget: `<@${targetUser.id}>`,
      });
      return;
    }

    if (interaction.commandName === 'judge') {
      const user1 = interaction.options.getUser('user1', true);
      const user2 = interaction.options.getUser('user2', true);
      const dispute = interaction.options.getString('dispute', true);

      const m1 = interaction.guild?.members.cache.get(user1.id);
      const m2 = interaction.guild?.members.cache.get(user2.id);
      const name1 = m1?.displayName || user1.globalName || user1.username;
      const name2 = m2?.displayName || user2.globalName || user2.username;

      const promptText =
        `Ты судья в суде Меллстроя. Спорят "${name1}" и "${name2}". Суть спора: "${dispute}". ` +
        `Вынеси максимально жёсткий, смешной и матерный вердикт (2–3 коротких предложения): кто прав, кто лох и какое наказание!`;

      await speakRoastInVoice(interaction, {
        promptText,
        logTitle: '⚖️ **[/judge]**',
        logTarget: `<@${user1.id}> vs <@${user2.id}>`,
      });
      return;
    }

    if (interaction.commandName === 'sound') {
      const name = interaction.options.getString('name', true);
      const sound = findSound(name);
      if (!sound) {
        await interaction.reply({
          content: `Звук \`${name}\` не найден. Закинь \`.mp3\` / \`.wav\` / \`.ogg\` файлы в папку:\n\`${SOUNDS_DIR}\``,
          ephemeral: true,
        });
        return;
      }
      await playSoundFile(interaction, sound);
      return;
    }

    if (interaction.commandName === 'ping') {
      await interaction.deferReply({ ephemeral: true });

      const checkEndpoint = async (label, url, options = {}) => {
        const started = Date.now();
        try {
          const res = await fetch(url, { ...options, signal: AbortSignal.timeout(5000) });
          const ms = Date.now() - started;
          return `${res.ok ? '🟢' : '🟡'} **${label}:** HTTP ${res.status} (${ms} ms)`;
        } catch (err) {
          const ms = Date.now() - started;
          return `🔴 **${label}:** ${err.message} (${ms} ms)`;
        }
      };

      const checks = await Promise.all([
        checkEndpoint('Whisper STT', `${config.stt.url}/health`),
        checkEndpoint('Pollinations LLM', `${config.llm.baseUrl}/models`, {
          headers: { Authorization: `Bearer ${config.llm.apiKey}` },
        }),
        checkEndpoint('Fish Audio', 'https://api.fish.audio/model?page_size=1', {
          headers: { Authorization: `Bearer ${config.fish.apiKey}` },
        }),
        config.video.baseUrl
          ? checkEndpoint('MyForge Video/Image', `${config.video.baseUrl}/api/health`)
          : Promise.resolve('⚪ **MyForge Video/Image:** VIDEO_API_BASE_URL не задан'),
      ]);

      await interaction.editReply([
        `📡 **Состояние API**`,
        `🟢 **Discord Gateway:** ${client.ws.ping} ms`,
        ...checks,
      ].join('\n'));
      return;
    }

    if (interaction.commandName === 'mode') {
      const raw = interaction.options.getString('name', true);
      const found = MODES.find((m) => m.id === raw || m.name.toLowerCase() === raw.toLowerCase());
      if (!found) {
        await interaction.reply({
          content: `Режим \`${raw}\` не найден. Выбери режим из автодополнения.`,
          ephemeral: true,
        });
        return;
      }
      const mode = setGuildMode(interaction.guildId, found.id);
      await interaction.reply({
        content: `🎭 Режим переключён на: ${mode.emoji} **${mode.name}**`,
        ephemeral: true,
      });
      void sendLogAndRefreshPanel(client, interaction.guildId, [
        `🎭 **[/mode]** <@${interaction.user.id}> → ${mode.emoji} **${mode.name}**`,
      ]);
      return;
    }

    if (interaction.commandName === 'instruct') {
      const text = interaction.options.getString('text', true);
      const saved = setCustomInstruction(interaction.guildId, text);
      await interaction.reply({
        content: saved
          ? `📝 Дополнительная инструкция установлена (основной характер из \`.env\` сохранён):\n> ${saved}`
          : '🧹 Дополнительная инструкция сброшена — работает только основная.',
        ephemeral: true,
      });
      void sendLogAndRefreshPanel(client, interaction.guildId, [
        `📝 **[/instruct]** <@${interaction.user.id}> → ${saved || 'сброшена'}`,
      ]);
      return;
    }

    if (interaction.commandName === 'panel') {
      await interaction.reply({ content: 'Создаю пользовательскую панель...', ephemeral: true });
      const sent = await interaction.channel.send(buildUserPanelPayload(interaction.guildId));
      registerUserPanel(interaction.channelId, sent.id);
      await interaction.editReply('✅ Пользовательская панель создана и закреплена внизу этого канала.');
      return;
    }

    if (interaction.commandName === 'profile') {
      const targetUser = interaction.options.getUser('user') || interaction.user;
      await interaction.reply({
        embeds: [buildProfileEmbed(targetUser, interaction.guild)],
        ephemeral: true,
      });
      return;
    }

    if (interaction.commandName === 'mp3') {
      const attachment = interaction.options.getAttachment('file', true);
      const isAudio =
        attachment.name?.toLowerCase().endsWith('.mp3') ||
        attachment.contentType?.startsWith('audio/');
      if (!isAudio) {
        await interaction.reply({
          content: 'Нужно прикрепить именно `.mp3` (или аудио) файл!',
          ephemeral: true,
        });
        return;
      }
      await playMp3Attachment(interaction, attachment);
      return;
    }

    if (interaction.commandName === 'radio') {
      const trackQuery = interaction.options.getString('track');
      await startRadio(interaction, trackQuery);
      return;
    }

    if (interaction.commandName === 'ask') {
      const question = interaction.options.getString('question', true);
      await interaction.deferReply();

      const key = interaction.guildId || interaction.user.id;
      const history = chatHistories.get(key) || [];
      const answer = await askLLMCustom(buildEffectiveSystemPrompt(interaction.guildId), question, history, 400);
      incrementStat(interaction.user.id, 'aiCount');

      history.push({ role: 'user', content: question });
      history.push({ role: 'assistant', content: answer });
      if (history.length > 10) {
        history.splice(0, history.length - 10);
      }
      chatHistories.set(key, history);

      const parts = splitMessage(answer);
      await interaction.editReply(parts[0]);
      for (let i = 1; i < parts.length; i++) {
        await interaction.followUp(parts[i]);
      }
    }
  } catch (err) {
    console.error(`Error handling /${interaction.commandName}:`, err);
    void sendLogAndRefreshPanel(client, interaction.guildId, [
      `❌ **[Ошибка /${interaction.commandName}]** <@${interaction.user.id}>`,
      `> \`${err.message || err}\``,
    ]);
    const errorMsg = `Ошибка: ${err.message || 'что-то пошло не так'}`;
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(errorMsg).catch(() => {});
    } else {
      await interaction.reply({ content: errorMsg, ephemeral: true }).catch(() => {});
    }
  }
});

client.on(Events.MessageCreate, async (message) => {
  if (!message.guild) return;
  if (message.author.id !== client.user?.id) {
    void refreshUserPanelIfPresent(client, message.guildId, message.channelId);
  }
  if (message.author.bot) return;
  incrementStat(message.author.id, 'chatCount');

  if (message.channelId === config.discord.ttsChannelId) {
    const text = message.content?.trim();
    if (!text) return;
    try {
      await speakMessageInVoice(message, text);
    } catch (err) {
      console.error('TTS channel message error:', err);
    }
    return;
  }

  if (client.user && message.mentions.has(client.user.id, { ignoreEveryone: true, ignoreRoles: true })) {
    const cleanQuestion = message.content
      .replace(new RegExp(`<@!?${client.user.id}>`, 'g'), '')
      .trim() || 'Скажи что-нибудь!';

    try {
      await message.channel.sendTyping().catch(() => {});
      const key = message.guildId;
      const history = chatHistories.get(key) || [];
      const mode = getGuildMode(message.guildId);
      const answer = await askLLMCustom(buildEffectiveSystemPrompt(message.guildId), cleanQuestion, history, 300);

      history.push({ role: 'user', content: cleanQuestion });
      history.push({ role: 'assistant', content: answer });
      if (history.length > 10) history.splice(0, history.length - 10);
      chatHistories.set(key, history);
      incrementStat(message.author.id, 'aiCount');

      const voiceButtonRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId('mention_speak_voice')
          .setLabel('🔊 В войс')
          .setStyle(ButtonStyle.Secondary)
      );

      const files = [];
      const cleanSpeechText = answer.replace(/[*_`~#]/g, '').trim();
      if (cleanSpeechText) {
        try {
          const mp3Buffer = await synthesizeSpeech(cleanSpeechText, { mood: mode.ttsMood });
          files.push(new AttachmentBuilder(mp3Buffer, { name: 'voice.mp3' }));
        } catch (voiceErr) {
          console.error('Mention TTS error:', voiceErr);
        }
      }

      await message.reply({
        content: answer.slice(0, 1950),
        files,
        components: [voiceButtonRow],
        allowedMentions: { repliedUser: false },
      });

      void sendLogAndRefreshPanel(client, message.guildId, [
        `🔔 **[@упоминание]** <@${message.author.id}>`,
        `> **Вопрос:** ${cleanQuestion}`,
        `> **Ответ:** ${answer.slice(0, 1000)}`,
      ]);
    } catch (err) {
      console.error('Mention AI error:', err);
      await message.reply(`Ошибка: ${err.message || 'что-то пошло не так'}`).catch(() => {});
    }
  }
});

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  handleVoiceStateUpdate(oldState, newState);
});

async function loginWithRetry() {
  while (true) {
    try {
      await client.login(config.discord.token);
      return;
    } catch (err) {
      console.error('[Discord Login] Failed, retrying in 5s:', err?.message || err);
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}

void loginWithRetry();
