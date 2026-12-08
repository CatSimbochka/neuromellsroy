const fs = require('fs');
const path = require('path');
const prism = require('prism-media');
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const {
  joinVoiceChannel,
  createAudioPlayer,
  VoiceConnectionStatus,
  EndBehaviorType,
  NoSubscriberBehavior,
  entersState,
} = require('@discordjs/voice');
const { askLLM, askLLMCustom, askLLMWithImage, transcribeAudio } = require('../services/ai');
const { synthesizeSpeech } = require('../services/tts');
const {
  isUserAllowedToSpeak,
  consumeListenOnce,
  sendLogAndRefreshPanel,
  getUserVoiceId,
  getGuildVolume,
  isGreetEnabled,
  getGuildMode,
  buildEffectiveSystemPrompt,
} = require('./panel');
const { incrementStat } = require('./stats');
const { listSounds } = require('../services/sounds');
const config = require('../config');
const {
  downsample48kStereoTo16kMono,
  computeRmsEnergy,
  playMp3Buffer,
  playAudioFile,
  playAudioUrl,
} = require('../services/audio');
const { getRadioTracks, findTrackIndex, formatDuration } = require('../services/radio');

const TOLY_SUMMER_VOICE_ID = 'd70bf8cd1f5a4882883246bc03a2f101';

const MIN_PCM_BYTES_48K_STEREO = 48000 * 4 * 0.6; // ~0.6 seconds
const MIN_RMS_ENERGY = 0.008;
const MAX_HISTORY_MESSAGES = 10;

const sessions = new Map();
const connectingPromises = new Map();
const radioStates = new Map();

const FILTER_ERROR_MP3 = path.resolve(__dirname, '../../assets/error_filter.mp3');
const GENERIC_ERROR_MP3 = path.resolve(__dirname, '../../assets/error_generic.mp3');
const SHUTDOWN_MP3 = path.resolve(__dirname, '../../assets/shutdown.mp3');

function isFilterError(err) {
  const msg = String(err?.message || err || '');
  return /CONTENT_FILTER|content_filter|content_policy|safety|moderation|jailbreak|filtered|400|403/i.test(msg);
}

async function playErrorVoice(session, err) {
  if (!session || session.destroyed) return;
  const filePath = isFilterError(err) ? FILTER_ERROR_MP3 : GENERIC_ERROR_MP3;
  try {
    const buf = fs.readFileSync(filePath);
    await playMp3Buffer(session.player, buf, getGuildVolume(session.guildId), session);
  } catch (playErr) {
    console.error(`[Voice][${session.guildId}] Failed to play error voice:`, playErr);
  }
}

function applyGuildVolume(guildId, volume) {
  const session = sessions.get(guildId);
  if (session?.currentResource?.volume) {
    session.currentResource.volume.setVolume(volume);
  }
}

function pushHistory(session, role, content) {
  session.history.push({ role, content });
  if (session.history.length > MAX_HISTORY_MESSAGES) {
    session.history.splice(0, session.history.length - MAX_HISTORY_MESSAGES);
  }
}

async function processQueue(session) {
  if (session.isProcessing || session.destroyed) return;
  session.isProcessing = true;
  try {
    while (!session.destroyed && session.queue.length > 0) {
      const task = session.queue.shift();
      try {
        await task();
      } catch (err) {
        console.error(`[Voice][${session.guildId}] Queued task error:`, err);
      }
    }
  } finally {
    session.isProcessing = false;
  }
}

function enqueueVoiceTask(session, taskFn) {
  if (!session || session.destroyed) return 0;
  session.queue.push(taskFn);
  const position = session.queue.length + (session.isProcessing ? 1 : 0);
  void processQueue(session);
  return position;
}

async function handleUtterance(session, userId, pcm48kStereo) {
  if (session.destroyed) return;
  if (pcm48kStereo.length < MIN_PCM_BYTES_48K_STEREO) return;

  const pcm16kMono = downsample48kStereoTo16kMono(pcm48kStereo);
  const rms = computeRmsEnergy(pcm16kMono);
  if (rms < MIN_RMS_ENERGY) return;

  try {
    console.log(`[Voice][${session.guildId}] Transcribing ${pcm16kMono.length} bytes locally...`);
    const transcript = await transcribeAudio(pcm16kMono);

    if (!transcript || transcript.length < 2) {
      return;
    }

    console.log(`[Voice][${session.guildId}] User ${userId}: ${transcript}`);
    incrementStat(userId, 'voiceCount');
    const wasOnceMode = consumeListenOnce(session.guildId);

    const mode = getGuildMode(session.guildId);
    const systemPrompt = buildEffectiveSystemPrompt(session.guildId);
    const reply = await askLLMCustom(systemPrompt, transcript, session.history);
    const cleanReply = reply.replace(/[*_`~#]/g, '').trim();
    console.log(`[Voice][${session.guildId}] Bot (${mode.id}): ${cleanReply}`);

    pushHistory(session, 'user', transcript);
    pushHistory(session, 'assistant', cleanReply);

    void sendLogAndRefreshPanel(session.client, session.guildId, [
      `🎙️ **[/voice • ${mode.emoji} ${mode.name}]** <@${userId}>`,
      `> **Расшифровал:** ${transcript}`,
      `> **Ответ:** ${cleanReply}`,
      ...(wasOnceMode ? ['> 🔇 *Режим автоматически переключён на «Не слушать никого».*'] : []),
    ]);

    if (session.destroyed) return;

    const mp3Buffer = await synthesizeSpeech(cleanReply, { mood: mode.ttsMood });
    console.log(`[TTS][${session.guildId}] Playing ${mp3Buffer.length} bytes...`);
    if (session.destroyed) return;

    await playMp3Buffer(session.player, mp3Buffer, getGuildVolume(session.guildId), session);
  } catch (err) {
    console.error(`[Voice][${session.guildId}] Error handling utterance:`, err);
    void sendLogAndRefreshPanel(session.client, session.guildId, [
      `❌ **[Ошибка /voice]** <@${userId}>`,
      `> \`${err.message || err}\``,
    ]);
    await playErrorVoice(session, err);
  }
}

function attachReceiver(session, guild) {
  const { receiver } = session.connection;

  receiver.speaking.on('start', (userId) => {
    if (session.destroyed) return;
    if (session.activeUsers.has(userId)) return;
    if (!isUserAllowedToSpeak(session.guildId, userId)) return;

    const member = guild.members.cache.get(userId);
    if (member?.user?.bot) return;

    session.activeUsers.add(userId);

    const opusStream = receiver.subscribe(userId, {
      end: {
        behavior: EndBehaviorType.AfterSilence,
        duration: 1000,
      },
    });

    const decoder = new prism.opus.Decoder({
      rate: 48000,
      channels: 2,
      frameSize: 960,
    });

    const chunks = [];
    let cleanedUp = false;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      session.activeUsers.delete(userId);
      opusStream.destroy();
      decoder.destroy();
    };

    opusStream.on('error', (err) => {
      console.warn(`[Voice][${session.guildId}] Opus stream error for ${userId}:`, err.message);
      cleanup();
    });

    decoder.on('error', (err) => {
      console.warn(`[Voice][${session.guildId}] Decoder error for ${userId}:`, err.message);
      cleanup();
    });

    decoder.on('data', (chunk) => {
      chunks.push(chunk);
    });

    decoder.on('end', () => {
      cleanup();
      if (chunks.length > 0 && session.queue.length < 10) {
        const pcmBuffer = Buffer.concat(chunks);
        enqueueVoiceTask(session, () => handleUtterance(session, userId, pcmBuffer));
      }
    });

    opusStream.pipe(decoder);
  });
}

async function _connectToVoiceChannel(guild, voiceChannel, botUser) {
  const permissions = voiceChannel.permissionsFor(botUser);
  if (!permissions?.has('Connect') || !permissions?.has('Speak')) {
    throw new Error('У меня нет прав подключаться или говорить в этом голосовом канале.');
  }

  const guildId = guild.id;
  if (sessions.has(guildId)) {
    leaveVoice(guildId);
  }

  const connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: false,
    selfMute: false,
  });

  const player = createAudioPlayer({
    behaviors: {
      noSubscriber: NoSubscriberBehavior.Play,
    },
  });

  connection.on('error', (err) => {
    console.error(`[Voice][${guildId}] Connection error:`, err);
  });
  player.on('error', (err) => {
    console.error(`[Voice][${guildId}] Player error:`, err);
  });

  connection.subscribe(player);

  const session = {
    guildId,
    guild,
    channelId: voiceChannel.id,
    client: guild.client,
    connection,
    player,
    currentResource: null,
    history: [],
    recentTranscripts: [],
    lastArbiterTime: 0,
    activeUsers: new Set(),
    queue: [],
    isProcessing: false,
    destroyed: false,
    minuteTimer: null,
    destroyWaiters: new Set(),
  };

  session.minuteTimer = setInterval(() => {
    if (session.destroyed) return;
    const ch = guild.channels.cache.get(session.channelId);
    if (!ch) return;
    for (const [uid, m] of ch.members) {
      if (!m.user?.bot) {
        incrementStat(uid, 'voiceMinutes', 1);
      }
    }
  }, 60_000);

  sessions.set(guildId, session);

  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      leaveVoice(guildId);
    }
  });

  connection.on(VoiceConnectionStatus.Destroyed, () => {
    session.destroyed = true;
    sessions.delete(guildId);
  });

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    attachReceiver(session, guild);
    return session;
  } catch (err) {
    leaveVoice(guildId);
    throw err;
  }
}

async function ensureSession(guild, voiceChannel, botUser) {
  const guildId = guild.id;
  const existing = sessions.get(guildId);
  if (existing && !existing.destroyed) {
    return existing;
  }

  if (connectingPromises.has(guildId)) {
    return connectingPromises.get(guildId);
  }

  const promise = _connectToVoiceChannel(guild, voiceChannel, botUser).finally(() => {
    connectingPromises.delete(guildId);
  });
  connectingPromises.set(guildId, promise);
  return promise;
}

async function joinVoice(interaction) {
  const voiceChannel = interaction.member?.voice?.channel;
  if (!voiceChannel) {
    await interaction.reply({
      content: 'Сначала зайди в голосовой канал!',
      ephemeral: true,
    });
    return;
  }

  await interaction.deferReply();

  try {
    await _connectToVoiceChannel(interaction.guild, voiceChannel, interaction.client.user);
    await interaction.editReply(`Зашёл в **${voiceChannel.name}** (DAVE E2EE активен). Говорите — я слушаю!`);
  } catch (err) {
    console.error(`[Voice][${interaction.guildId}] Failed to join voice:`, err);
    await interaction.editReply(err.message || 'Не удалось подключиться к голосовому каналу.');
  }
}

async function speakTextInVoice(interaction, text, mood = 'neutral') {
  const cleanText = text.replace(/[*_`~#]/g, '').trim();
  if (!cleanText) {
    await interaction.reply({
      content: 'Текст для озвучки пустой!',
      ephemeral: true,
    });
    return;
  }

  const guildId = interaction.guildId;
  let session = sessions.get(guildId);

  if (!session || session.destroyed) {
    const voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel) {
      await interaction.reply({
        content: 'Сначала зайди в голосовой канал (или запусти `/voice`)!',
        ephemeral: true,
      });
      return;
    }
    await interaction.deferReply();
    try {
      session = await ensureSession(interaction.guild, voiceChannel, interaction.client.user);
    } catch (err) {
      console.error(`[TTS Command][${guildId}] Connect error:`, err);
      await interaction.editReply(`Ошибка подключения к войсу: ${err.message || err}`).catch(() => {});
      return;
    }
  } else {
    await interaction.deferReply();
  }

  const pos = enqueueVoiceTask(session, async () => {
    try {
      console.log(`[TTS Command][${guildId}] ${interaction.user.tag} (mood=${mood}): ${cleanText}`);
      void sendLogAndRefreshPanel(session.client, guildId, [
        `🔊 **[/tts]** <@${interaction.user.id}> (${mood})`,
        `> **Озвучил:** ${cleanText}`,
      ]);
      const mp3Buffer = await synthesizeSpeech(cleanText, { mood });
      console.log(`[TTS][${guildId}] Playing ${mp3Buffer.length} bytes...`);
      if (!session.destroyed) {
        await playMp3Buffer(session.player, mp3Buffer, getGuildVolume(guildId), session);
      }
      incrementStat(interaction.user.id, 'ttsCount');
      await interaction.editReply(`Озвучил: ${cleanText}`).catch(() => {});
    } catch (err) {
      console.error(`[TTS Command][${guildId}] Error:`, err);
      void sendLogAndRefreshPanel(session.client, guildId, [
        `❌ **[Ошибка /tts]** <@${interaction.user.id}>`,
        `> \`${err.message || err}\``,
      ]);
      await playErrorVoice(session, err);
      await interaction.editReply(`Ошибка: ${err.message || 'не удалось озвучить'}`).catch(() => {});
    }
  });

  if (pos > 1) {
    await interaction.editReply(`Добавлено в очередь (#${pos}): ${cleanText}`);
  }
}

async function speakChannelPhrase(interaction, text) {
  const guildId = interaction.guildId;
  let session = sessions.get(guildId);

  if (!session || session.destroyed) {
    const voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel) {
      await interaction.reply({
        content: 'Сначала зайди в голосовой канал (или запусти `/voice`)!',
        ephemeral: true,
      });
      return;
    }
    await interaction.deferReply({ ephemeral: true });
    session = await _connectToVoiceChannel(interaction.guild, voiceChannel, interaction.client.user);
  } else {
    await interaction.deferReply({ ephemeral: true });
  }

  const cleanText = text.replace(/[*_`~#]/g, '').trim();
  const customVoiceId = getUserVoiceId(interaction.user.id);

  const pos = enqueueVoiceTask(session, async () => {
    try {
      console.log(`[Preset Phrase][${guildId}] ${interaction.user.tag} (voice=${customVoiceId || 'default'}): ${cleanText}`);
      void sendLogAndRefreshPanel(session.client, guildId, [
        `🗣️ **[Пресет / TTS-канал]** <@${interaction.user.id}>`,
        `> **Озвучил (${customVoiceId ? `голос \`${customVoiceId}\`` : 'Меллстрой'}):** ${cleanText}`,
      ]);
      const mp3Buffer = await synthesizeSpeech(cleanText, { voiceId: customVoiceId, mood: 'neutral' });
      console.log(`[TTS][${guildId}] Playing ${mp3Buffer.length} bytes...`);
      if (!session.destroyed) {
        await playMp3Buffer(session.player, mp3Buffer, getGuildVolume(guildId), session);
      }
      await interaction.editReply(`🗣️ Озвучил: ${cleanText}`).catch(() => {});
    } catch (err) {
      console.error(`[Preset Phrase][${guildId}] Error:`, err);
      void sendLogAndRefreshPanel(session.client, guildId, [
        `❌ **[Ошибка пресета]** <@${interaction.user.id}>`,
        `> \`${err.message || err}\``,
      ]);
      await playErrorVoice(session, err);
      await interaction.editReply(`Ошибка: ${err.message || 'не удалось озвучить'}`).catch(() => {});
    }
  });

  if (pos > 1) {
    await interaction.editReply(`Добавлено в очередь (#${pos}): ${cleanText}`);
  }
}

async function speakMessageInVoice(message, text) {
  const guildId = message.guildId;
  if (!guildId) return;

  const cleanText = text.replace(/[*_`~#]/g, '').trim();
  if (!cleanText) return;

  let session = sessions.get(guildId);
  if (!session || session.destroyed) {
    const voiceChannel = message.member?.voice?.channel;
    if (!voiceChannel) return;
    try {
      session = await ensureSession(message.guild, voiceChannel, message.client.user);
    } catch (err) {
      console.error(`[TTS Channel][${guildId}] Connect error:`, err);
      await message.react('❌').catch(() => {});
      return;
    }
  }

  await message.react('⏳').catch(() => {});

  const customVoiceId = getUserVoiceId(message.author.id);
  enqueueVoiceTask(session, async () => {
    try {
      console.log(`[TTS Channel][${guildId}] ${message.author.tag} (voice=${customVoiceId || 'default'}): ${cleanText}`);
      void sendLogAndRefreshPanel(session.client, guildId, [
        `🗣️ **[TTS-канал]** <@${message.author.id}>`,
        `> **Озвучил (${customVoiceId ? `голос \`${customVoiceId}\`` : 'Меллстрой'}):** ${cleanText}`,
      ]);
      let mp3Buffer;
      try {
        mp3Buffer = await synthesizeSpeech(cleanText, { voiceId: customVoiceId, mood: 'neutral' });
      } catch (ttsErr) {
        if (customVoiceId) {
          console.warn(`[TTS Channel][${guildId}] Custom voice ${customVoiceId} failed, falling back to default:`, ttsErr.message);
          mp3Buffer = await synthesizeSpeech(cleanText, { mood: 'neutral' });
        } else {
          throw ttsErr;
        }
      }
      console.log(`[TTS][${guildId}] Playing ${mp3Buffer.length} bytes...`);
      if (!session.destroyed) {
        await playMp3Buffer(session.player, mp3Buffer, getGuildVolume(guildId), session);
      }
      incrementStat(message.author.id, 'ttsCount');
      await message.reactions.cache.get('⏳')?.users.remove(message.client.user.id).catch(() => {});
      await message.react('✅').catch(() => {});
    } catch (err) {
      console.error(`[TTS Channel][${guildId}] Error:`, err);
      await message.reactions.cache.get('⏳')?.users.remove(message.client.user.id).catch(() => {});
      await message.react('❌').catch(() => {});
      void sendLogAndRefreshPanel(session.client, guildId, [
        `❌ **[Ошибка TTS-канала]** <@${message.author.id}>`,
        `> \`${err.message || err}\``,
      ]);
      await playErrorVoice(session, err);
    }
  });
}

async function askInVoice(interaction, question) {
  const guildId = interaction.guildId;
  let session = sessions.get(guildId);

  if (!session || session.destroyed) {
    const voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel) {
      await interaction.reply({
        content: 'Сначала зайди в голосовой канал (или запусти `/voice`)!',
        ephemeral: true,
      });
      return;
    }
    await interaction.deferReply({ ephemeral: true });
    session = await _connectToVoiceChannel(interaction.guild, voiceChannel, interaction.client.user);
  } else {
    await interaction.deferReply({ ephemeral: true });
  }

  const pos = enqueueVoiceTask(session, async () => {
    try {
      const mode = getGuildMode(guildId);
      const systemPrompt = buildEffectiveSystemPrompt(guildId);
      console.log(`[Say Command][${guildId}] ${interaction.user.tag}: ${question}`);
      const reply = await askLLMCustom(systemPrompt, question, session.history);
      incrementStat(interaction.user.id, 'aiCount');
      const cleanReply = reply.replace(/[*_`~#]/g, '').trim();
      console.log(`[Say Command][${guildId}] Bot (${mode.id}): ${cleanReply}`);

      pushHistory(session, 'user', question);
      pushHistory(session, 'assistant', cleanReply);

      void sendLogAndRefreshPanel(session.client, guildId, [
        `💬 **[/say • ${mode.emoji} ${mode.name}]** <@${interaction.user.id}>`,
        `> **Запрос:** ${question}`,
        `> **Ответ:** ${cleanReply}`,
      ]);

      const mp3Buffer = await synthesizeSpeech(cleanReply, { mood: mode.ttsMood });
      console.log(`[TTS][${guildId}] Playing ${mp3Buffer.length} bytes...`);
      if (!session.destroyed) {
        await playMp3Buffer(session.player, mp3Buffer, getGuildVolume(guildId), session);
      }
      await interaction.editReply('Ответил в войсе.').catch(() => {});
    } catch (err) {
      console.error(`[Say Command][${guildId}] Error:`, err);
      void sendLogAndRefreshPanel(session.client, guildId, [
        `❌ **[Ошибка /say]** <@${interaction.user.id}>`,
        `> \`${err.message || err}\``,
      ]);
      await playErrorVoice(session, err);
      await interaction.editReply(`Ошибка: ${err.message || 'что-то пошло не так'}`).catch(() => {});
    }
  });

  if (pos > 1) {
    await interaction.editReply(`Добавлено в очередь (#${pos})...`);
  }
}

async function speakRoastInVoice(interaction, { promptText, imageUrl = null, logTitle, logTarget }) {
  const guildId = interaction.guildId;
  let session = sessions.get(guildId);

  if (!session || session.destroyed) {
    const voiceChannel = interaction.member?.voice?.channel;
    if (voiceChannel) {
      await interaction.deferReply();
      session = await _connectToVoiceChannel(interaction.guild, voiceChannel, interaction.client.user);
    } else {
      await interaction.deferReply();
    }
  } else {
    await interaction.deferReply();
  }

  const runRoast = async () => {
    const reply = imageUrl
      ? await askLLMWithImage(promptText, imageUrl)
      : await askLLM(promptText, []);
    incrementStat(interaction.user.id, 'aiCount');
    const cleanReply = reply.replace(/[*_`~#]/g, '').trim();

    void sendLogAndRefreshPanel(interaction.client, guildId, [
      `${logTitle} <@${interaction.user.id}> → ${logTarget}`,
      `> **Прожарка:** ${cleanReply}`,
    ]);

    if (session && !session.destroyed) {
      const mp3Buffer = await synthesizeSpeech(cleanReply, { mood: 'angry' });
      console.log(`[TTS][${guildId}] Playing roast ${mp3Buffer.length} bytes...`);
      if (!session.destroyed) {
        await playMp3Buffer(session.player, mp3Buffer, getGuildVolume(guildId), session);
      }
      await interaction.editReply(`🔥 **Прожарка для ${logTarget}:**\n> ${cleanReply}`).catch(() => {});
    } else {
      await interaction.editReply(`🔥 **Прожарка для ${logTarget}:**\n> ${cleanReply}`).catch(() => {});
    }
  };

  if (session && !session.destroyed) {
    const pos = enqueueVoiceTask(session, async () => {
      try {
        await runRoast();
      } catch (err) {
        console.error(`[Roast][${guildId}] Error:`, err);
        void sendLogAndRefreshPanel(interaction.client, guildId, [
          `❌ **[Ошибка ${logTitle}]** <@${interaction.user.id}>`,
          `> \`${err.message || err}\``,
        ]);
        await playErrorVoice(session, err);
        await interaction.editReply(`Ошибка: ${err.message || 'не удалось прожарить'}`).catch(() => {});
      }
    });
    if (pos > 1) {
      await interaction.editReply(`🔥 Прожарка добавлена в очередь (#${pos})...`);
    }
  } else {
    await runRoast();
  }
}

async function runAiBattle(interaction, topic, rounds = 3) {
  const guildId = interaction.guildId;
  let session = sessions.get(guildId);

  if (!session || session.destroyed) {
    const voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel) {
      await interaction.reply({
        content: 'Сначала зайди в голосовой канал (или запусти `/voice`)!',
        ephemeral: true,
      });
      return;
    }
    await interaction.deferReply();
    session = await _connectToVoiceChannel(interaction.guild, voiceChannel, interaction.client.user);
  } else {
    await interaction.deferReply();
  }

  const tolySystem =
    'Ты — Толя Саммер (Toly Summer), дерзкий, харизматичный стример и спорщик. Ты споришь в голосовом чате с Меллстроем. Отвечай коротко (1–2 предложения, до 22 слов), колко, эмоционально, с матом и подколами в адрес Меллстроя.';
  const mellSystem =
    `${config.llm.systemPrompt} Сейчас ты жёстко споришь с Толей Саммером (Toly Summer). Отвечай ему коротко (1–2 предложения, до 22 слов), перебивай и наезжай на него!`;

  const pos = enqueueVoiceTask(session, async () => {
    try {
      const battleLog = [];
      let lastToly = '';
      let lastMell = '';

      await interaction.editReply(`⚔️ **Битва ИИ: Toly Summer vs Меллстрой**\nТема: *${topic}* (раундов: ${rounds})`);

      for (let r = 1; r <= rounds; r++) {
        if (session.destroyed) break;

        const tolyPrompt =
          r === 1
            ? `Начни спор с Меллстроем на тему: "${topic}". Сделай первый дерзкий наезд!`
            : `Меллстрой только что сказал тебе: "${lastMell}". Ответь ему жёстко по теме "${topic}"!`;
        const tolyReply = (await askLLMCustom(tolySystem, tolyPrompt, [], 130)).replace(/[*_`~#]/g, '').trim();
        lastToly = tolyReply;
        battleLog.push(`🟦 **Toly Summer:** ${tolyReply}`);

        const tolyMp3 = await synthesizeSpeech(tolyReply, { voiceId: TOLY_SUMMER_VOICE_ID, mood: 'angry' });
        if (session.destroyed) break;
        await playMp3Buffer(session.player, tolyMp3, getGuildVolume(guildId), session);

        if (session.destroyed) break;

        const mellPrompt = `Толя Саммер только что сказал тебе: "${lastToly}". Разнеси его в ответ по теме "${topic}"!`;
        const mellReply = (await askLLMCustom(mellSystem, mellPrompt, [], 130)).replace(/[*_`~#]/g, '').trim();
        lastMell = mellReply;
        battleLog.push(`🟥 **Меллстрой:** ${mellReply}`);

        const mellMp3 = await synthesizeSpeech(mellReply, { mood: 'angry' });
        if (session.destroyed) break;
        await playMp3Buffer(session.player, mellMp3, getGuildVolume(guildId), session);
      }

      const summary = `⚔️ **Битва завершена (${topic}):**\n${battleLog.join('\n')}`;
      await interaction.editReply(summary.slice(0, 1950)).catch(() => {});
      void sendLogAndRefreshPanel(interaction.client, guildId, [
        `⚔️ **[/battle_ai]** <@${interaction.user.id}> — *${topic}*`,
        ...battleLog,
      ]);
    } catch (err) {
      console.error(`[BattleAI][${guildId}] Error:`, err);
      void sendLogAndRefreshPanel(interaction.client, guildId, [
        `❌ **[Ошибка /battle_ai]** <@${interaction.user.id}>`,
        `> \`${err.message || err}\``,
      ]);
      await playErrorVoice(session, err);
      await interaction.editReply(`Ошибка: ${err.message || 'битва сорвалась'}`).catch(() => {});
    }
  });

  if (pos > 1) {
    await interaction.editReply(`⚔️ Битва добавлена в очередь (#${pos})...`);
  }
}

async function playSoundFile(interaction, sound) {
  const guildId = interaction.guildId;
  let session = sessions.get(guildId);

  if (!session || session.destroyed) {
    const voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel) {
      await interaction.reply({
        content: 'Сначала зайди в голосовой канал (или запусти `/voice`)!',
        ephemeral: true,
      });
      return;
    }
    await interaction.deferReply({ ephemeral: true });
    session = await _connectToVoiceChannel(interaction.guild, voiceChannel, interaction.client.user);
  } else {
    await interaction.deferReply({ ephemeral: true });
  }

  const pos = enqueueVoiceTask(session, async () => {
    try {
      console.log(`[Sound][${guildId}] Playing ${sound.fileName}`);
      void sendLogAndRefreshPanel(session.client, guildId, [
        `🎵 **[/sound]** <@${interaction.user.id}> → \`${sound.fileName}\``,
      ]);
      if (!session.destroyed) {
        await playAudioFile(session.player, sound.filePath, getGuildVolume(guildId), session);
      }
      await interaction.editReply(`🎵 Проиграл: **${sound.name}**`).catch(() => {});
    } catch (err) {
      console.error(`[Sound][${guildId}] Error:`, err);
      await interaction.editReply(`Ошибка: ${err.message || 'не удалось воспроизвести'}`).catch(() => {});
    }
  });

  if (pos > 1) {
    await interaction.editReply(`🎵 Звук добавлен в очередь (#${pos}): **${sound.name}**`);
  }
}

function handleVoiceStateUpdate(oldState, newState) {
  const member = newState.member || oldState.member;
  if (!member || member.user?.bot) return;

  const guild = newState.guild || oldState.guild;
  const guildId = guild?.id;
  if (!guildId) return;

  let session = sessions.get(guildId);

  // 201: Auto-join if bot is not in voice and a channel now has 2+ non-bot members
  if ((!session || session.destroyed) && newState.channel && oldState.channelId !== newState.channelId) {
    const nonBotCount = newState.channel.members.filter((m) => !m.user?.bot).size;
    if (nonBotCount >= 2) {
      const perms = newState.channel.permissionsFor(guild.client.user);
      if (perms?.has('Connect') && perms?.has('Speak')) {
        void _connectToVoiceChannel(guild, newState.channel, guild.client.user)
          .then(() => {
            void sendLogAndRefreshPanel(guild.client, guildId, [
              `🤖 **[Авто-вход]** Зашёл в **${newState.channel.name}** (в канале ${nonBotCount} чел.)`,
            ]);
          })
          .catch((err) => console.warn(`[AutoJoin][${guildId}] Failed:`, err.message));
      }
    }
    return;
  }

  if (!isGreetEnabled(guildId)) return;
  if (!session || session.destroyed || !session.channelId) return;

  const joinedBotChannel = newState.channelId === session.channelId && oldState.channelId !== session.channelId;
  const leftBotChannel = oldState.channelId === session.channelId && newState.channelId !== session.channelId;

  if (!joinedBotChannel && !leftBotChannel) return;
  if (session.queue.length >= 6) return;

  const displayName = member.displayName || member.user.globalName || member.user.username;
  const eventPrompt = joinedBotChannel
    ? `В голосовой канал только что зашёл участник "${displayName}". Поприветствуй его максимально коротко (1 предложение, до 15 слов), дерзко и с матом в стиле Меллстроя!`
    : `Из голосового канала только что вышел участник "${displayName}". Проводи его максимально коротко (1 предложение, до 15 слов), дерзко и с матом в стиле Меллстроя!`;

  enqueueVoiceTask(session, async () => {
    try {
      const reply = (await askLLM(eventPrompt, [])).replace(/[*_`~#]/g, '').trim();
      void sendLogAndRefreshPanel(session.client, guildId, [
        `${joinedBotChannel ? '👋 **[Вход в войс]**' : '🚪 **[Выход из войса]**'} <@${member.id}>`,
        `> **Реплика:** ${reply}`,
      ]);
      const mp3Buffer = await synthesizeSpeech(reply, { mood: 'angry' });
      if (!session.destroyed) {
        await playMp3Buffer(session.player, mp3Buffer, getGuildVolume(guildId), session);
      }
    } catch (err) {
      console.warn(`[VoiceGreet][${guildId}] Error:`, err.message);
    }
  });
}

async function announceAfkState(interaction, isAfk) {
  const guildId = interaction.guildId;
  let session = sessions.get(guildId);
  const member = interaction.member;
  const displayName = member?.displayName || interaction.user.globalName || interaction.user.username;

  if (!session || session.destroyed) {
    const voiceChannel = member?.voice?.channel;
    if (!voiceChannel) {
      await interaction.reply({
        content: isAfk ? '😴 Отметил тебя как АФК.' : '☕ С возвращением!',
        ephemeral: true,
      });
      return;
    }
    await interaction.deferReply({ ephemeral: true });
    session = await _connectToVoiceChannel(interaction.guild, voiceChannel, interaction.client.user);
  } else {
    await interaction.deferReply({ ephemeral: true });
  }

  const phrase = isAfk
    ? `${displayName} ушёл в АФК!`
    : `${displayName} вернулся, погнали дальше!`;

  enqueueVoiceTask(session, async () => {
    try {
      const mp3Buffer = await synthesizeSpeech(phrase, { mood: 'neutral' });
      if (!session.destroyed) {
        await playMp3Buffer(session.player, mp3Buffer, getGuildVolume(guildId), session);
      }
    } catch (err) {
      console.warn(`[AFK][${guildId}] Error:`, err.message);
    }
  });

  await interaction.editReply(isAfk ? '😴 Озвучил, что ты АФК!' : '☕ Озвучил, что ты вернулся!').catch(() => {});
}

async function speakReplyInVoice(guild, memberVoiceChannel, text, mood = 'angry') {
  const guildId = guild.id;
  let session = sessions.get(guildId);

  if (!session || session.destroyed) {
    if (!memberVoiceChannel) return false;
    session = await _connectToVoiceChannel(guild, memberVoiceChannel, guild.client.user);
  }

  const cleanText = text.replace(/[*_`~#]/g, '').trim();
  if (!cleanText) return false;

  enqueueVoiceTask(session, async () => {
    try {
      const mp3Buffer = await synthesizeSpeech(cleanText, { mood });
      if (!session.destroyed) {
        await playMp3Buffer(session.player, mp3Buffer, getGuildVolume(guildId), session);
      }
    } catch (err) {
      console.error(`[MentionVoice][${guildId}] Error:`, err);
      await playErrorVoice(session, err);
    }
  });
  return true;
}

async function playMp3Attachment(interaction, attachment) {
  const guildId = interaction.guildId;
  let session = sessions.get(guildId);

  if (!session || session.destroyed) {
    const voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel) {
      await interaction.reply({
        content: 'Сначала зайди в голосовой канал (или запусти `/voice`)!',
        ephemeral: true,
      });
      return;
    }
    await interaction.deferReply();
    session = await _connectToVoiceChannel(interaction.guild, voiceChannel, interaction.client.user);
  } else {
    await interaction.deferReply();
  }

  const pos = enqueueVoiceTask(session, async () => {
    try {
      const res = await fetch(attachment.url);
      if (!res.ok) {
        throw new Error(`Не удалось скачать файл (${res.status})`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      console.log(`[MP3][${guildId}] Playing ${attachment.name} (${buf.length} bytes)`);
      void sendLogAndRefreshPanel(session.client, guildId, [
        `🎵 **[/mp3]** <@${interaction.user.id}> → \`${attachment.name}\``,
      ]);
      if (!session.destroyed) {
        await playMp3Buffer(session.player, buf, getGuildVolume(guildId), session);
      }
      await interaction.editReply(`🎵 Проиграл: **${attachment.name}**`).catch(() => {});
    } catch (err) {
      console.error(`[MP3][${guildId}] Error:`, err);
      void sendLogAndRefreshPanel(session.client, guildId, [
        `❌ **[Ошибка /mp3]** <@${interaction.user.id}>`,
        `> \`${err.message || err}\``,
      ]);
      await interaction.editReply(`Ошибка: ${err.message || 'не удалось воспроизвести MP3'}`).catch(() => {});
    }
  });

  if (pos > 1) {
    await interaction.editReply(`🎵 Добавлено в очередь (#${pos}): **${attachment.name}**`);
  }
}

async function playRandomSound(interaction) {
  const sounds = listSounds();
  if (sounds.length === 0) {
    await interaction.reply({
      content: 'В папке `assets/sounds` пока нет ни одного аудиофайла!',
      ephemeral: true,
    });
    return;
  }
  const picked = sounds[Math.floor(Math.random() * sounds.length)];
  await playSoundFile(interaction, picked);
}

async function announceShutdownAndLeaveAll() {
  const active = Array.from(sessions.values()).filter((s) => !s.destroyed);
  if (active.length === 0) return;

  let shutdownBuf = null;
  try {
    if (fs.existsSync(SHUTDOWN_MP3)) {
      shutdownBuf = fs.readFileSync(SHUTDOWN_MP3);
    }
  } catch {
    // ignore
  }

  await Promise.all(
    active.map(async (session) => {
      session.queue.length = 0;
      try {
        session.player.stop(true);
      } catch {
        // ignore
      }
      if (shutdownBuf) {
        try {
          await Promise.race([
            playMp3Buffer(session.player, shutdownBuf, getGuildVolume(session.guildId), session),
            new Promise((r) => setTimeout(r, 3500)),
          ]);
        } catch {
          // ignore
        }
      }
      leaveVoice(session.guildId);
    })
  );
}

function stopRadioState(guildId, client = null) {
  const state = radioStates.get(guildId);
  if (!state) return;
  state.active = false;
  state.generation += 1;
  if (client) {
    void updateRadioMessage(client, guildId);
  }
}

function buildProgressBar(elapsedSec, totalSec, width = 14) {
  if (!totalSec || totalSec <= 0) return '▬▬▬▬▬▬▬▬▬▬▬▬▬▬';
  const ratio = Math.max(0, Math.min(1, elapsedSec / totalSec));
  const pos = Math.min(width - 1, Math.round(ratio * (width - 1)));
  let bar = '';
  for (let i = 0; i < width; i++) {
    bar += i === pos ? '🔘' : '▬';
  }
  return bar;
}

function buildRadioPlayerPayload(guildId) {
  const state = radioStates.get(guildId);
  const track = state?.currentTrack;
  const volPercent = Math.round(getGuildVolume(guildId) * 100);

  const elapsedSec =
    state?.active && state?.startedAt
      ? Math.max(
          0,
          Math.floor((((state.paused && state.pausedAt) ? state.pausedAt : Date.now()) - state.startedAt) / 1000)
        )
      : 0;
  const totalSec = track?.dur || 0;
  const clampedElapsed = totalSec > 0 ? Math.min(elapsedSec, totalSec) : elapsedSec;

  const embed = new EmbedBuilder()
    .setColor(state?.active ? 0x5865f2 : 0x4f545c)
    .setTitle('📻 burmalda.fm — Радио')
    .setDescription(
      track
        ? [
            `**Сейчас играет:** ${track.title}`,
            `**Исполнитель:** ${track.artist}`,
            '',
            `\`${formatDuration(clampedElapsed)}\` ${buildProgressBar(clampedElapsed, totalSec)} \`${formatDuration(totalSec)}\``,
          ].join('\n')
        : 'Трек не выбран.'
    )
    .addFields(
      {
        name: 'Статус',
        value: !state?.active ? '⏹️ Остановлено' : state.paused ? '⏸️ На паузе' : '▶️ Играет',
        inline: true,
      },
      {
        name: 'Трек',
        value: state?.tracks?.length ? `#${state.currentIndex + 1} из ${state.tracks.length}` : '—',
        inline: true,
      },
      {
        name: 'Громкость',
        value: `${volPercent}%`,
        inline: true,
      },
      {
        name: 'Режим',
        value: state?.shuffle ? '🔀 Перемешка' : '🔁 По порядку',
        inline: true,
      }
    )
    .setFooter({ text: 'burmalda.wtf • прямой поток без скачивания' });

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('radio_prev')
      .setLabel('⏮️ Предыдущий')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!state?.tracks?.length),
    new ButtonBuilder()
      .setCustomId('radio_pause')
      .setLabel(state?.paused ? '▶️ Продолжить' : '⏸️ Пауза')
      .setStyle(state?.paused ? ButtonStyle.Success : ButtonStyle.Secondary)
      .setDisabled(!state?.active),
    new ButtonBuilder()
      .setCustomId('radio_next')
      .setLabel('⏭️ Следующий')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(!state?.tracks?.length)
  );

  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('radio_stop')
      .setLabel('⏹️ Стоп')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(!state?.active)
  );

  return { embeds: [embed], components: [row1, row2] };
}

async function updateRadioMessage(client, guildId) {
  const state = radioStates.get(guildId);
  if (!state?.channelId || !state?.messageId || !client) return;
  try {
    const channel = await client.channels.fetch(state.channelId).catch(() => null);
    if (!channel?.isTextBased()) return;
    const msg = await channel.messages.fetch(state.messageId).catch(() => null);
    if (!msg) return;
    await msg.edit(buildRadioPlayerPayload(guildId));
  } catch {
    // ignore deleted/missing message
  }
}

function pickNextIndex(state, direction = 1) {
  const len = state.tracks.length;
  if (len <= 1) return 0;
  if (state.shuffle) {
    let next = state.currentIndex;
    while (next === state.currentIndex) {
      next = Math.floor(Math.random() * len);
    }
    return next;
  }
  return (state.currentIndex + direction + len) % len;
}

async function runRadioLoop(guildId, client) {
  const state = radioStates.get(guildId);
  if (!state || !state.active) return;

  const gen = ++state.generation;
  while (state.active && state.generation === gen) {
    const session = sessions.get(guildId);
    if (!session || session.destroyed) {
      state.active = false;
      await updateRadioMessage(client, guildId);
      return;
    }

    const track = state.tracks[state.currentIndex];
    if (!track) {
      state.active = false;
      await updateRadioMessage(client, guildId);
      return;
    }

    state.currentTrack = track;
    state.startedAt = Date.now();
    void updateRadioMessage(client, guildId);

    try {
      console.log(`[Radio][${guildId}] Streaming: ${track.title} (${track.url})`);
      await playAudioUrl(session.player, track.url, getGuildVolume(guildId), session);
    } catch (err) {
      if (!state.active || state.generation !== gen || session.destroyed) {
        return;
      }
      console.error(`[Radio][${guildId}] Track playback error (${track.title}):`, err);
    }

    if (!state.active || state.generation !== gen || session.destroyed) {
      return;
    }

    state.history.push(state.currentIndex);
    if (state.history.length > 50) state.history.shift();
    state.currentIndex = pickNextIndex(state, 1);
  }
}

async function startRadio(interaction, trackQuery = null) {
  const guildId = interaction.guildId;
  const voiceChannel = interaction.member?.voice?.channel;
  let session = sessions.get(guildId);

  if ((!session || session.destroyed) && !voiceChannel) {
    await interaction.reply({
      content: 'Сначала зайди в голосовой канал!',
      ephemeral: true,
    });
    return;
  }

  await interaction.deferReply();

  try {
    const tracks = await getRadioTracks();
    if (!tracks.length) {
      await interaction.editReply('Плейлист `burmalda.wtf` пуст.');
      return;
    }

    if (!session || session.destroyed) {
      session = await ensureSession(interaction.guild, voiceChannel, interaction.client.user);
    }

    let startIndex = Math.floor(Math.random() * tracks.length);
    if (trackQuery) {
      const foundIdx = findTrackIndex(tracks, trackQuery);
      if (foundIdx !== -1) {
        startIndex = foundIdx;
      }
    }

    const prev = radioStates.get(guildId);
    if (prev) {
      prev.active = false;
      prev.generation += 1;
    }

    const state = {
      active: true,
      paused: false,
      pausedAt: null,
      tracks,
      currentIndex: startIndex,
      currentTrack: tracks[startIndex],
      startedAt: Date.now(),
      shuffle: true,
      history: [],
      generation: (prev?.generation || 0) + 1,
      channelId: interaction.channelId,
      messageId: null,
    };
    radioStates.set(guildId, state);

    try {
      session.player.stop(true);
    } catch {
      // ignore
    }

    const replyMsg = await interaction.editReply(buildRadioPlayerPayload(guildId));
    state.messageId = replyMsg.id;
    state.channelId = replyMsg.channelId;

    void runRadioLoop(guildId, interaction.client);
  } catch (err) {
    console.error(`[Radio][${guildId}] Start error:`, err);
    await interaction.editReply(`Ошибка запуска радио: ${err.message || err}`).catch(() => {});
  }
}

async function handleRadioButton(interaction) {
  const guildId = interaction.guildId;
  const state = radioStates.get(guildId);
  if (!state) {
    await interaction.reply({
      content: 'Радио сейчас не запущено. Используй `/radio`.',
      ephemeral: true,
    });
    return;
  }

  state.channelId = interaction.channelId;
  state.messageId = interaction.message.id;

  if (interaction.customId === 'radio_pause') {
    const session = sessions.get(guildId);
    if (!session || session.destroyed || !state.active) {
      await interaction.reply({ content: 'Радио сейчас не играет.', ephemeral: true });
      return;
    }
    if (state.paused) {
      session.player.unpause();
      if (state.pausedAt && state.startedAt) {
        state.startedAt += Date.now() - state.pausedAt;
      }
      state.paused = false;
      state.pausedAt = null;
    } else {
      session.player.pause();
      state.paused = true;
      state.pausedAt = Date.now();
    }
    await interaction.update(buildRadioPlayerPayload(guildId));
    return;
  }

  if (interaction.customId === 'radio_stop') {
    state.active = false;
    state.paused = false;
    state.pausedAt = null;
    state.generation += 1;
    const session = sessions.get(guildId);
    if (session && !session.destroyed) {
      try {
        session.player.stop(true);
      } catch {
        // ignore
      }
    }
    await interaction.update(buildRadioPlayerPayload(guildId));
    return;
  }

  if (interaction.customId === 'radio_next' || interaction.customId === 'radio_prev') {
    const voiceChannel = interaction.member?.voice?.channel;
    let session = sessions.get(guildId);
    if (!session || session.destroyed) {
      if (!voiceChannel) {
        await interaction.reply({
          content: 'Сначала зайди в голосовой канал!',
          ephemeral: true,
        });
        return;
      }
      session = await ensureSession(interaction.guild, voiceChannel, interaction.client.user);
    }

    if (interaction.customId === 'radio_prev') {
      if (state.history?.length) {
        state.currentIndex = state.history.pop();
      } else {
        state.currentIndex = pickNextIndex(state, -1);
      }
    } else {
      state.history.push(state.currentIndex);
      if (state.history.length > 50) state.history.shift();
      state.currentIndex = pickNextIndex(state, 1);
    }
    state.currentTrack = state.tracks[state.currentIndex];
    state.startedAt = Date.now();
    state.paused = false;
    state.pausedAt = null;
    state.active = true;
    state.generation += 1;

    try {
      session.player.stop(true);
    } catch {
      // ignore
    }

    await interaction.update(buildRadioPlayerPayload(guildId));
    void runRadioLoop(guildId, interaction.client);
  }
}

function stopVoicePlayback(guildId) {
  stopRadioState(guildId);
  const session = sessions.get(guildId);
  if (!session || session.destroyed) return false;

  session.queue.length = 0;
  try {
    session.player.stop(true);
  } catch {
    // ignore
  }
  session.isProcessing = false;
  return true;
}

function leaveVoice(guildId) {
  const session = sessions.get(guildId);
  if (!session) return false;

  stopRadioState(guildId, session.client);
  session.destroyed = true;
  session.queue.length = 0;
  if (session.destroyWaiters) {
    for (const cb of [...session.destroyWaiters]) {
      try {
        cb();
      } catch {
        // ignore
      }
    }
    session.destroyWaiters.clear();
  }
  if (session.minuteTimer) {
    clearInterval(session.minuteTimer);
    session.minuteTimer = null;
  }
  sessions.delete(guildId);

  try {
    session.player.stop(true);
  } catch {
    // ignore
  }

  try {
    session.connection.destroy();
  } catch {
    // ignore
  }

  return true;
}

module.exports = {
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
};
