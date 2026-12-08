const fs = require('fs');
const path = require('path');

const STATS_FILE = path.resolve(__dirname, '../../stats.json');

/**
 * @type {Record<string, {
 *   voiceCount: number,
 *   ttsCount: number,
 *   aiCount: number,
 *   mediaCount: number,
 *   chatCount: number,
 *   voiceMinutes: number,
 *   memeStatus: string,
 *   memeStatusUpdatedAt: number
 * }>}
 */
let stats = {};

function _defaultEntry() {
  return {
    voiceCount: 0,
    ttsCount: 0,
    aiCount: 0,
    mediaCount: 0,
    chatCount: 0,
    voiceMinutes: 0,
    memeStatus: 'Обычный чилловый чел',
    memeStatusUpdatedAt: 0,
  };
}

function _load() {
  try {
    if (fs.existsSync(STATS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        for (const [uid, val] of Object.entries(parsed)) {
          stats[uid] = { ..._defaultEntry(), ...val };
        }
      }
    }
  } catch (err) {
    console.warn('[Stats] Failed to load stats.json:', err.message);
  }
}

function _save() {
  try {
    fs.writeFileSync(STATS_FILE, JSON.stringify(stats, null, 2), 'utf8');
  } catch (err) {
    console.warn('[Stats] Failed to save stats.json:', err.message);
  }
}

_load();

function getUserStats(userId) {
  return stats[userId] || _defaultEntry();
}

function incrementStat(userId, field, amount = 1) {
  if (!userId) return;
  if (!stats[userId]) {
    stats[userId] = _defaultEntry();
  }
  stats[userId][field] = (stats[userId][field] || 0) + amount;
  _save();
}

function getTopTitles() {
  const entries = Object.entries(stats);
  if (entries.length === 0) {
    return { pofigistId: null, favoriteId: null };
  }

  // 282: Главный пофигист — сидит в войсе, но почти не пишет в чат
  let pofigistId = null;
  let bestPofigScore = -Infinity;
  for (const [uid, st] of entries) {
    if ((st.voiceMinutes || 0) === 0 && (st.voiceCount || 0) === 0) continue;
    const score = (st.voiceMinutes || 0) * 10 + (st.voiceCount || 0) - (st.chatCount || 0) * 5;
    if (score > bestPofigScore) {
      bestPofigScore = score;
      pofigistId = uid;
    }
  }

  // 284: Любимчик Меллстроя — больше всех общается с ботом
  let favoriteId = null;
  let bestFavScore = 0;
  for (const [uid, st] of entries) {
    const score = (st.voiceCount || 0) + (st.ttsCount || 0) + (st.aiCount || 0);
    if (score > bestFavScore) {
      bestFavScore = score;
      favoriteId = uid;
    }
  }

  return { pofigistId, favoriteId };
}

const FALLBACK_MEME_STATUSES = [
  'Диванный критик 80 уровня',
  'Молчит в войсе как партизан',
  'Главный поставщик контента',
  'Ожидает додепа в 3 ночи',
  'Профессиональный пофигист',
  'Мастер нажимать одну кнопку',
];

async function refreshMemeStatuses(askLLMCustomFn) {
  const entries = Object.entries(stats);
  if (entries.length === 0) return;

  for (const [uid, st] of entries) {
    try {
      const prompt =
        `Статистика участника: ${st.voiceMinutes} мин в войсе, ${st.voiceCount} фраз боту, ` +
        `${st.ttsCount} озвучек, ${st.chatCount} сообщений в чате, ${st.mediaCount} генераций. ` +
        `Придумай ему короткий смешной мемный статус (3–6 слов, без кавычек и смайлов) в стиле Меллстроя.`;
      const status = (
        await askLLMCustomFn(
          'Ты придумываешь короткие смешные мемные статусы (3-6 слов) для профиля Discord.',
          prompt,
          [],
          40
        )
      )
        .replace(/["«»*`]/g, '')
        .trim();
      if (status) {
        st.memeStatus = status.slice(0, 80);
        st.memeStatusUpdatedAt = Date.now();
      }
    } catch {
      st.memeStatus = FALLBACK_MEME_STATUSES[Math.floor(Math.random() * FALLBACK_MEME_STATUSES.length)];
      st.memeStatusUpdatedAt = Date.now();
    }
  }
  _save();
}

function startMemeStatusScheduler(askLLMCustomFn) {
  const THIRTY_MINUTES = 30 * 60 * 1000;
  // Refresh once shortly after boot if stale (>30m), then every 30 minutes
  const now = Date.now();
  const anyStale = Object.values(stats).some((s) => now - (s.memeStatusUpdatedAt || 0) >= THIRTY_MINUTES);
  if (anyStale) {
    setTimeout(() => void refreshMemeStatuses(askLLMCustomFn), 10_000);
  }
  return setInterval(() => {
    void refreshMemeStatuses(askLLMCustomFn);
  }, THIRTY_MINUTES);
}

module.exports = {
  getUserStats,
  incrementStat,
  getTopTitles,
  refreshMemeStatuses,
  startMemeStatusScheduler,
};
