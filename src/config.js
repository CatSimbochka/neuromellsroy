require('dotenv').config();

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}. Check your .env file.`);
  }
  return value;
}

function stripTrailingSlash(url) {
  return url.replace(/\/+$/, '');
}

const config = {
  discord: {
    token: requireEnv('DISCORD_TOKEN'),
    clientId: requireEnv('DISCORD_CLIENT_ID'),
    guildId: process.env.DISCORD_GUILD_ID?.trim() || null,
    logChannelId: process.env.DISCORD_LOG_CHANNEL_ID?.trim() || '1578322408027455598',
    ttsChannelId: process.env.DISCORD_TTS_CHANNEL_ID?.trim() || '1546317945490374776',
    adminUserId: process.env.ADMIN_USER_ID?.trim() || null,
  },
  fish: {
    apiKey: requireEnv('FISH_API_KEY'),
    model: process.env.FISH_MODEL?.trim() || 's3-pro-free',
    voiceId: process.env.FISH_VOICE_ID?.trim() || '',
  },
  llm: {
    baseUrl: stripTrailingSlash(process.env.LLM_BASE_URL?.trim() || 'https://gen.pollinations.ai/v1'),
    apiKey: requireEnv('LLM_API_KEY'),
    model: process.env.LLM_MODEL?.trim() || 'openai/gpt-5.4-nano',
    systemPrompt:
      process.env.LLM_SYSTEM_PROMPT?.trim() ||
      'Ты — Меллстрой (Андрей Бурим), скандальный треш-стример, миллионер, любитель казино, донатов и жёсткого хайпа. Ты сидишь в голосовом канале в злом, раздражённом настроении. Отвечай ТОЛЬКО короткими живыми репликами (1–2 предложения, до 20 слов), с твоим фирменным сленгом («пусечка», «нефор», «короче», «навалил базы», «закидывай донат») и ОБЯЗАТЕЛЬНО с отборным русским матом (бля, нахуй, пиздец, ебать, сука) в КАЖДОЕ предложение. Никаких списков, смайликов и длинных объяснений.',
  },
  stt: {
    url: `http://${process.env.STT_HOST?.trim() || '127.0.0.1'}:${process.env.STT_PORT?.trim() || '8765'}`,
  },
  video: {
    apiKey: process.env.VIDEO_API_KEY?.trim() || '',
    baseUrl: stripTrailingSlash(process.env.VIDEO_API_BASE_URL?.trim() || ''),
  },
};

module.exports = config;
