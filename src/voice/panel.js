const fs = require('fs');
const path = require('path');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
} = require('discord.js');
const config = require('../config');
const { MODES, getModeById } = require('./modes');

const ALL_COMMANDS = [
  'voice', 'leave', 'ask', 'tts', 'say', 'stop',
  'video', 'image', 'itsme', 'voices',
  'roast', 'roast_img', 'preset', 'preset_save', 'preset_delete',
  'battle_ai', 'diss', 'judge', 'ping', 'sound', 'mode',
  'instruct', 'panel', 'profile', 'mp3',
];
const VOICES_FILE = path.resolve(__dirname, '../../voices.json');

/** @type {Map<string, string>} */
const userVoices = new Map();

function _loadUserVoices() {
  try {
    if (fs.existsSync(VOICES_FILE)) {
      const raw = JSON.parse(fs.readFileSync(VOICES_FILE, 'utf8'));
      for (const [uid, vid] of Object.entries(raw)) {
        if (typeof vid === 'string' && vid.trim()) {
          userVoices.set(uid, vid.trim());
        }
      }
    }
  } catch (err) {
    console.warn('[Voices] Failed to load voices.json:', err.message);
  }
}

function _saveUserVoices() {
  try {
    const obj = Object.fromEntries(userVoices.entries());
    fs.writeFileSync(VOICES_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch (err) {
    console.warn('[Voices] Failed to save voices.json:', err.message);
  }
}

_loadUserVoices();

function getUserVoiceId(userId) {
  return userVoices.get(userId) || null;
}

function setUserVoiceId(userId, voiceId) {
  const clean = (voiceId || '').trim();
  if (!clean || clean.toLowerCase() === 'default' || clean.toLowerCase() === 'reset') {
    userVoices.delete(userId);
    _saveUserVoices();
    return null;
  }
  userVoices.set(userId, clean);
  _saveUserVoices();
  return clean;
}

function isAdmin(interaction) {
  if (config.discord.adminUserId) {
    return interaction.user.id === config.discord.adminUserId;
  }
  return Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.Administrator));
}

/** @type {Map<string, object>} */
const guildSettings = new Map();

/** @type {string | null} */
let lastPanelMessageId = null;

/** @type {Map<string, string>} channelId -> messageId for public user panels */
const userPanelMessages = new Map();

/** @type {Map<string, Promise<void>>} */
const userPanelChains = new Map();

/** Serializes log + panel reposting so the panel always stays at the bottom */
let logChain = Promise.resolve();

function getSettings(guildId) {
  const key = guildId || 'default';
  let s = guildSettings.get(key);
  if (!s) {
    s = {
      listenMode: 'all', // 'all' | 'none' | 'selected' | 'button' | 'once'
      buttonListening: false,
      onceUserId: null,
      allowedUsers: new Set(),
      ignoredUsers: new Set(),
      disabledCommands: new Set(),
      volume: 1.0, // 0.5 | 1.0 | 1.5
      greetEnabled: true,
      modeId: 'angry',
      customInstruction: '',
    };
    guildSettings.set(key, s);
  }
  return s;
}

function getGuildMode(guildId) {
  return getModeById(getSettings(guildId).modeId);
}

function setGuildMode(guildId, modeId) {
  const mode = getModeById(modeId);
  getSettings(guildId).modeId = mode.id;
  return mode;
}

function getCustomInstruction(guildId) {
  return getSettings(guildId).customInstruction || '';
}

function setCustomInstruction(guildId, text) {
  const clean = (text || '').trim();
  if (!clean || clean.toLowerCase() === 'reset' || clean.toLowerCase() === 'сброс') {
    getSettings(guildId).customInstruction = '';
    return '';
  }
  getSettings(guildId).customInstruction = clean;
  return clean;
}

function buildEffectiveSystemPrompt(guildId) {
  const mode = getGuildMode(guildId);
  const basePrompt = mode.id === 'angry' ? config.llm.systemPrompt : mode.prompt;
  const extra = getCustomInstruction(guildId);
  if (!extra) return basePrompt;
  return `${basePrompt}\n\nДОПОЛНИТЕЛЬНАЯ ИНСТРУКЦИЯ ОТ ПОЛЬЗОВАТЕЛЯ (сохраняй свой основной характер из базовой инструкции, но обязательно выполни это указание): ${extra}`;
}

function getGuildVolume(guildId) {
  return getSettings(guildId).volume;
}

function isGreetEnabled(guildId) {
  return getSettings(guildId).greetEnabled;
}

function isUserAllowedToSpeak(guildId, userId) {
  const s = getSettings(guildId);
  if (s.listenMode === 'once') return s.onceUserId === userId;
  if (s.ignoredUsers.has(userId)) return false;
  if (s.listenMode === 'none') return false;
  if (s.listenMode === 'button') return s.buttonListening;
  if (s.listenMode === 'selected') return s.allowedUsers.has(userId);
  return true;
}

function activateListenOnce(guildId, userId) {
  const s = getSettings(guildId);
  s.listenMode = 'once';
  s.onceUserId = userId;
  s.buttonListening = false;
}

function consumeListenOnce(guildId) {
  const s = getSettings(guildId);
  if (s.listenMode !== 'once') return false;
  s.listenMode = 'none';
  s.onceUserId = null;
  return true;
}

function toggleIgnoreUser(guildId, userId) {
  const s = getSettings(guildId);
  if (s.ignoredUsers.has(userId)) {
    s.ignoredUsers.delete(userId);
    return false;
  }
  s.ignoredUsers.add(userId);
  return true;
}

function isCommandDisabled(guildId, commandName) {
  return getSettings(guildId).disabledCommands.has(commandName);
}

function formatMode(s) {
  switch (s.listenMode) {
    case 'all':
      return '🔊 Слушать всех';
    case 'none':
      return '🔇 Не слушать никого';
    case 'selected':
      return s.allowedUsers.size > 0
        ? `🎯 Только выбранные (${Array.from(s.allowedUsers).map((id) => `<@${id}>`).join(', ')})`
        : '🎯 Только выбранные (никто не выбран)';
    case 'button':
      return s.buttonListening
        ? '🎙️ По кнопке: **СЛУШАЮ**'
        : '⏸️ По кнопке: **ПАУЗА**';
    case 'once':
      return `🎯 На 1 фразу: ${s.onceUserId ? `<@${s.onceUserId}>` : '—'}`;
    default:
      return '🔊 Слушать всех';
  }
}

function buildPanelPayload(guildId) {
  const s = getSettings(guildId);

  const commandsStatus = ALL_COMMANDS.map((cmd) => {
    const disabled = s.disabledCommands.has(cmd);
    return `${disabled ? '🚫' : '✅'} \`/${cmd}\``;
  }).join('  ');

  const volPct = Math.round(s.volume * 100);
  const activeMode = getModeById(s.modeId);

  const embed = new EmbedBuilder()
    .setTitle('🎛️ Панель управления ботом')
    .setColor(s.listenMode === 'none' || (s.listenMode === 'button' && !s.buttonListening) ? 0xed4245 : 0x57f287)
    .addFields(
      { name: 'Режим прослушивания', value: formatMode(s), inline: true },
      { name: 'Характер / Настройки', value: `${activeMode.emoji} **${activeMode.name}**  •  🔊 **${volPct}%**  •  👋 **${s.greetEnabled ? 'ВКЛ' : 'ВЫКЛ'}**`, inline: true },
      { name: 'Команды', value: commandsStatus, inline: false }
    );

  const rowButtons = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('panel_listen_all')
      .setLabel('Слушать всех')
      .setStyle(s.listenMode === 'all' ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('panel_listen_none')
      .setLabel('Не слушать')
      .setStyle(s.listenMode === 'none' ? ButtonStyle.Danger : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('panel_listen_toggle')
      .setLabel(s.listenMode === 'button' && s.buttonListening ? '🔇 Стоп (кнопка)' : '🎙️ Слушать (кнопка)')
      .setStyle(s.listenMode === 'button' && s.buttonListening ? ButtonStyle.Primary : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('panel_cycle_volume')
      .setLabel(`🔊 ${volPct}%`)
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('panel_toggle_greet')
      .setLabel(s.greetEnabled ? '👋 Вход/Выход: ВКЛ' : '👋 Вход/Выход: ВЫКЛ')
      .setStyle(s.greetEnabled ? ButtonStyle.Success : ButtonStyle.Secondary)
  );

  const rowUsers = new ActionRowBuilder().addComponents(
    new UserSelectMenuBuilder()
      .setCustomId('panel_select_users')
      .setPlaceholder('Кого слушать (выбери пользователей)')
      .setMinValues(0)
      .setMaxValues(10)
  );

  const rowCommands = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId('panel_toggle_cmd')
      .setPlaceholder('Запретить / разрешить команду')
      .addOptions(
        ALL_COMMANDS.slice(0, 25).map((cmd) => {
          const disabled = s.disabledCommands.has(cmd);
          return {
            label: `/${cmd} — ${disabled ? 'Запрещена (нажми чтобы разрешить)' : 'Разрешена (нажми чтобы запретить)'}`,
            value: cmd,
            emoji: disabled ? '🚫' : '✅',
          };
        })
      )
  );

  const rowQuickVoice = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('panel_quick_voice')
      .setLabel('Войти (/voice)')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId('panel_quick_stop')
      .setLabel('Стоп (/stop)')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId('panel_quick_leave')
      .setLabel('Выйти (/leave)')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('panel_open_modes')
      .setLabel('🎭 Режим (/mode)')
      .setStyle(ButtonStyle.Primary)
  );

  const rowQuickActions = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('panel_quick_tts')
      .setLabel('Озвучить (/tts)')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId('panel_quick_say')
      .setLabel('Ответить в войс (/say)')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId('panel_quick_ask')
      .setLabel('Спросить в чат (/ask)')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('panel_admin_set_voice')
      .setLabel('Голос юзера (Админ)')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('panel_admin_bot_status')
      .setLabel('Статус (Админ)')
      .setStyle(ButtonStyle.Secondary)
  );

  return {
    embeds: [embed],
    components: [rowButtons, rowUsers, rowCommands, rowQuickVoice, rowQuickActions],
  };
}

function buildUserPanelPayload(guildId) {
  const s = getSettings(guildId);
  const activeMode = getModeById(s.modeId);

  const embed = new EmbedBuilder()
    .setTitle('🤖 Меню NeuroMellstroy')
    .setDescription('Быстрые действия для участников (без админ-настроек)')
    .setColor(0x5865f2)
    .addFields(
      { name: 'Текущий характер', value: `${activeMode.emoji} **${activeMode.name}**`, inline: true },
      { name: 'Громкость', value: `🔊 **${Math.round(s.volume * 100)}%**`, inline: true }
    );

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('panel_quick_voice').setLabel('Войти (/voice)').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('panel_quick_tts').setLabel('Озвучить (/tts)').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('panel_quick_say').setLabel('Ответить в войс (/say)').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('panel_quick_ask').setLabel('Спросить в чат (/ask)').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('panel_toggle_ignore_me').setLabel('🔇 Не слушать меня').setStyle(ButtonStyle.Danger)
  );

  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('panel_open_modes').setLabel('🎭 Режим').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('panel_user_profile').setLabel('📊 Профиль').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('panel_random_sound').setLabel('🎵 Рандомный мем').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('panel_user_afk').setLabel('😴 Я АФК').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('panel_user_back').setLabel('☕ Вернулся').setStyle(ButtonStyle.Success)
  );

  const row3 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('panel_listen_once').setLabel('🎙️ Слушать меня (1 раз)').setStyle(ButtonStyle.Primary)
  );

  return { embeds: [embed], components: [row1, row2, row3] };
}

function registerUserPanel(channelId, messageId) {
  if (channelId && messageId) {
    userPanelMessages.set(channelId, messageId);
  }
}

function refreshUserPanelIfPresent(client, guildId, channelId) {
  const prevMsgId = userPanelMessages.get(channelId);
  if (!prevMsgId) return Promise.resolve();

  const prevChain = userPanelChains.get(channelId) || Promise.resolve();
  const nextChain = prevChain
    .then(async () => {
      const currentMsgId = userPanelMessages.get(channelId);
      if (!currentMsgId) return;

      const channel = client.channels.cache.get(channelId) || (await client.channels.fetch(channelId));
      if (!channel || !channel.isTextBased()) return;

      try {
        const oldMsg = await channel.messages.fetch(currentMsgId);
        await oldMsg.delete();
      } catch {
        // ignore if already deleted
      }

      const sent = await channel.send(buildUserPanelPayload(guildId));
      userPanelMessages.set(channelId, sent.id);
    })
    .catch((err) => {
      console.warn(`[UserPanel] Failed to refresh in ${channelId}:`, err.message);
    });

  userPanelChains.set(channelId, nextChain);
  return nextChain;
}

async function _postPanelAtBottom(channel, guildId) {
  if (lastPanelMessageId) {
    try {
      const oldMsg = await channel.messages.fetch(lastPanelMessageId);
      await oldMsg.delete();
    } catch {
      // ignore if already deleted
    }
    lastPanelMessageId = null;
  }

  const sent = await channel.send(buildPanelPayload(guildId));
  lastPanelMessageId = sent.id;
}

function sendLogAndRefreshPanel(client, guildId, lines) {
  const channelId = config.discord.logChannelId;
  if (!channelId || !client) return Promise.resolve();

  logChain = logChain
    .then(async () => {
      const channel = client.channels.cache.get(channelId) || (await client.channels.fetch(channelId));
      if (!channel || !channel.isTextBased()) return;

      if (lines && lines.length > 0) {
        const text = lines.join('\n').slice(0, 1950);
        await channel.send({ content: text, allowedMentions: { parse: [] } });
      }

      await _postPanelAtBottom(channel, guildId || config.discord.guildId);
    })
    .catch((err) => {
      console.warn(`[LogChannel] Failed to send log/panel to ${channelId}:`, err.message);
    });

  return logChain;
}

async function handlePanelInteraction(interaction) {
  const guildId = interaction.guildId || config.discord.guildId;
  const s = getSettings(guildId);

  if (interaction.isButton()) {
    if (interaction.customId === 'panel_admin_bot_status') {
      if (!isAdmin(interaction)) {
        await interaction.reply({
          content: '⛔ Только администратор может менять статус и аватарку бота.',
          ephemeral: true,
        });
        return true;
      }

      const modal = new ModalBuilder()
        .setCustomId('modal_admin_bot_status')
        .setTitle('Статус и аватарка бота (Админ)');
      modal.addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('input_status_text')
            .setLabel('Текст статуса (например: Смотрит стрим)')
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setMaxLength(100)
        ),
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('input_avatar_url')
            .setLabel('URL новой аватарки (необязательно)')
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setMaxLength(300)
        )
      );
      await interaction.showModal(modal);
      return true;
    }

    if (interaction.customId === 'panel_open_modes') {
      const menu = new StringSelectMenuBuilder()
        .setCustomId('select_bot_mode')
        .setPlaceholder('Выбери режим характера (23 варианта)')
        .addOptions(
          MODES.slice(0, 25).map((m) => ({
            label: `${m.emoji} ${m.name}`,
            value: m.id,
            default: s.modeId === m.id,
          }))
        );
      await interaction.reply({
        content: `🎭 Текущий режим: ${getModeById(s.modeId).emoji} **${getModeById(s.modeId).name}**`,
        components: [new ActionRowBuilder().addComponents(menu)],
        ephemeral: true,
      });
      return true;
    }

    if (interaction.customId === 'panel_quick_tts') {
      const modal = new ModalBuilder()
        .setCustomId('modal_quick_tts')
        .setTitle('Озвучить текст (/tts)');
      modal.addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('input_text')
            .setLabel('Текст для озвучки')
            .setStyle(TextInputStyle.Paragraph)
            .setRequired(true)
            .setMaxLength(500)
        )
      );
      await interaction.showModal(modal);
      return true;
    }

    if (interaction.customId === 'panel_quick_say') {
      const modal = new ModalBuilder()
        .setCustomId('modal_quick_say')
        .setTitle('Спросить в войс (/say)');
      modal.addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('input_text')
            .setLabel('Вопрос или тема для нейросети')
            .setStyle(TextInputStyle.Paragraph)
            .setRequired(true)
            .setMaxLength(1500)
        )
      );
      await interaction.showModal(modal);
      return true;
    }

    if (interaction.customId === 'panel_quick_ask') {
      const modal = new ModalBuilder()
        .setCustomId('modal_quick_ask')
        .setTitle('Спросить в чат (/ask)');
      modal.addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('input_text')
            .setLabel('Твой вопрос')
            .setStyle(TextInputStyle.Paragraph)
            .setRequired(true)
            .setMaxLength(1500)
        )
      );
      await interaction.showModal(modal);
      return true;
    }

    if (interaction.customId === 'panel_admin_set_voice') {
      if (!isAdmin(interaction)) {
        await interaction.reply({
          content: '⛔ Только администратор может менять голос другим пользователям.',
          ephemeral: true,
        });
        return true;
      }

      const modal = new ModalBuilder()
        .setCustomId('modal_admin_set_voice')
        .setTitle('Изменить голос пользователя (Админ)');
      modal.addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('input_user_id')
            .setLabel('ID пользователя Discord (или @упоминание)')
            .setStyle(TextInputStyle.Short)
            .setRequired(true)
            .setMaxLength(50)
        ),
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('input_voice_id')
            .setLabel('ID голоса Fish Audio (или default)')
            .setStyle(TextInputStyle.Short)
            .setRequired(true)
            .setMaxLength(120)
        )
      );
      await interaction.showModal(modal);
      return true;
    }

    if (interaction.customId === 'panel_listen_all') {
      s.listenMode = 'all';
      s.buttonListening = false;
    } else if (interaction.customId === 'panel_listen_none') {
      s.listenMode = 'none';
      s.buttonListening = false;
    } else if (interaction.customId === 'panel_listen_toggle') {
      if (s.listenMode === 'button') {
        s.buttonListening = !s.buttonListening;
      } else {
        s.listenMode = 'button';
        s.buttonListening = true;
      }
    } else if (interaction.customId === 'panel_cycle_volume') {
      const levels = [0.5, 1.0, 1.5];
      const idx = levels.indexOf(s.volume);
      s.volume = levels[(idx + 1) % levels.length];
    } else if (interaction.customId === 'panel_toggle_greet') {
      s.greetEnabled = !s.greetEnabled;
    } else {
      return false;
    }

    await interaction.update(buildPanelPayload(guildId));
    lastPanelMessageId = interaction.message.id;
    return true;
  }

  if (interaction.isUserSelectMenu() && interaction.customId === 'panel_select_users') {
    s.allowedUsers = new Set(interaction.values);
    s.listenMode = s.allowedUsers.size > 0 ? 'selected' : 'all';
    s.buttonListening = false;
    await interaction.update(buildPanelPayload(guildId));
    lastPanelMessageId = interaction.message.id;
    return true;
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'panel_toggle_cmd') {
    const cmd = interaction.values[0];
    if (s.disabledCommands.has(cmd)) {
      s.disabledCommands.delete(cmd);
    } else {
      s.disabledCommands.add(cmd);
    }
    await interaction.update(buildPanelPayload(guildId));
    lastPanelMessageId = interaction.message.id;
    return true;
  }

  return false;
}

module.exports = {
  isUserAllowedToSpeak,
  activateListenOnce,
  consumeListenOnce,
  toggleIgnoreUser,
  isCommandDisabled,
  getGuildVolume,
  isGreetEnabled,
  getGuildMode,
  setGuildMode,
  getCustomInstruction,
  setCustomInstruction,
  buildEffectiveSystemPrompt,
  buildUserPanelPayload,
  registerUserPanel,
  refreshUserPanelIfPresent,
  sendLogAndRefreshPanel,
  handlePanelInteraction,
  getUserVoiceId,
  setUserVoiceId,
  isAdmin,
};
