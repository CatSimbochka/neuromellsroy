const config = require('../config');

const FISH_TTS_URL = 'https://api.fish.audio/v1/tts';

async function synthesizeSpeech(text, options = {}) {
  const cleanText = text?.trim();
  if (!cleanText) {
    throw new Error('Cannot synthesize empty text.');
  }

  const { voiceId = null, mood = 'neutral' } = options;

  let styledText = cleanText;
  if (mood === 'angry') {
    styledText = `[angry] ${cleanText}`;
  } else if (mood === 'kind') {
    styledText = `[happy] ${cleanText}`;
  }

  const body = {
    text: styledText,
    format: 'mp3',
    prosody: {
      speed: 1.08,
      volume: 6,
    },
  };

  const targetVoiceId = voiceId || config.fish.voiceId;
  if (targetVoiceId) {
    body.reference_id = targetVoiceId;
  }

  const response = await fetch(FISH_TTS_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.fish.apiKey}`,
      'Content-Type': 'application/json',
      model: config.fish.model,
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw new Error(`Fish Audio API error (${response.status}): ${errorText || response.statusText}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

async function searchVoices(query, pageSize = 10) {
  const params = new URLSearchParams({
    page_size: String(pageSize),
    page_number: '1',
    sort_by: 'task_count',
  });
  if (query && query.trim()) {
    params.set('title', query.trim());
  }

  const response = await fetch(`https://api.fish.audio/model?${params}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${config.fish.apiKey}`,
    },
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw new Error(`Fish Audio search error (${response.status}): ${errorText || response.statusText}`);
  }

  const data = await response.json();
  return {
    total: data?.total || 0,
    items: (data?.items || []).map((item) => ({
      id: item._id,
      title: item.title || 'Без названия',
      languages: Array.isArray(item.languages) ? item.languages.join(', ') : '',
      uses: item.task_count || 0,
    })),
  };
}

module.exports = {
  synthesizeSpeech,
  searchVoices,
};
