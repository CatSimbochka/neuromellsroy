const config = require('../config');

async function askLLM(userText, history = []) {
  return _callChatCompletions([
    { role: 'system', content: config.llm.systemPrompt },
    ...history,
    { role: 'user', content: userText },
  ]);
}

async function askLLMCustom(systemPrompt, userText, history = [], maxTokens = 180) {
  return _callChatCompletions(
    [
      { role: 'system', content: systemPrompt },
      ...history,
      { role: 'user', content: userText },
    ],
    maxTokens
  );
}

async function askLLMWithImage(promptText, imageUrl) {
  return _callChatCompletions([
    { role: 'system', content: config.llm.systemPrompt },
    {
      role: 'user',
      content: [
        { type: 'text', text: promptText },
        { type: 'image_url', image_url: { url: imageUrl } },
      ],
    },
  ]);
}

async function _callChatCompletions(messages, maxTokens = 150) {
  const response = await fetch(`${config.llm.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.llm.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: config.llm.model,
      messages,
      temperature: 0.85,
      max_tokens: maxTokens,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    const isFilter = /content_filter|content_policy|safety|moderation|filtered|policy_violation/i.test(errorText);
    const prefix = isFilter ? 'CONTENT_FILTER: ' : '';
    throw new Error(`${prefix}LLM API error (${response.status}): ${errorText || response.statusText}`);
  }

  const data = await response.json();
  const choice = data?.choices?.[0];
  if (choice?.finish_reason === 'content_filter') {
    throw new Error('CONTENT_FILTER: Response blocked by content filter.');
  }

  const reply = choice?.message?.content?.trim();
  if (!reply) {
    throw new Error('LLM API returned an empty response.');
  }
  return reply;
}

/**
 * Transcribes 16kHz mono 16-bit PCM using the local Python faster-whisper server.
 *
 * @param {Buffer} pcm16kMono
 * @returns {Promise<string>}
 */
let sttEnabled = process.env.STT_ENABLED !== 'false';

function setSttEnabled(enabled) {
  sttEnabled = Boolean(enabled);
}

function pcm16kToWav(pcmBuffer) {
  const header = Buffer.alloc(44);
  const byteRate = 16000 * 2;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuffer.length, 40);
  return Buffer.concat([header, pcmBuffer]);
}

async function transcribeWithGroq(pcm16kMono) {
  const groqKey = process.env.GROQ_API_KEY?.trim();
  if (!groqKey) return '';

  const wavBuffer = pcm16kToWav(pcm16kMono);
  const form = new FormData();
  form.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'audio.wav');
  form.append('model', 'whisper-large-v3-turbo');
  form.append('language', 'ru');

  const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${groqKey}`,
    },
    body: form,
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw new Error(`Groq STT error (${response.status}): ${errorText || response.statusText}`);
  }

  const data = await response.json();
  return data?.text?.trim() || '';
}

async function transcribeAudio(pcm16kMono) {
  if (!sttEnabled) {
    return transcribeWithGroq(pcm16kMono);
  }

  try {
    const response = await fetch(`${config.stt.url}/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: pcm16kMono,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`Local Whisper STT error (${response.status}): ${errorText || response.statusText}`);
    }

    const data = await response.json();
    return data?.text?.trim() || '';
  } catch (err) {
    if (process.env.GROQ_API_KEY?.trim()) {
      return transcribeWithGroq(pcm16kMono);
    }
    throw err;
  }
}

module.exports = {
  askLLM,
  askLLMCustom,
  askLLMWithImage,
  transcribeAudio,
  setSttEnabled,
};
