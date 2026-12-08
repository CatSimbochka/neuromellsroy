const { spawn } = require('child_process');
const { MessageFlags, Routes } = require('discord.js');

/**
 * Runs ffmpeg with the provided arguments and piped stdin buffer, returning stdout as a Buffer.
 */
function runFfmpeg(args, inputBuffer) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { windowsHide: true });
    const stdoutChunks = [];
    const stderrChunks = [];

    proc.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    proc.stderr.on('data', (chunk) => stderrChunks.push(chunk));

    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0) {
        resolve(Buffer.concat(stdoutChunks));
      } else {
        const stderr = Buffer.concat(stderrChunks).toString('utf8').slice(-400);
        reject(new Error(`ffmpeg exited with code ${code}: ${stderr}`));
      }
    });

    proc.stdin.on('error', () => {});
    proc.stdin.end(inputBuffer);
  });
}

/**
 * Builds a Discord voice-message waveform (base64 of 0..255 amplitude bytes, up to 256 samples).
 */
function buildWaveform(pcmBuffer, durationSecs) {
  const totalSamples = Math.floor(pcmBuffer.length / 2);
  if (totalSamples === 0) {
    return Buffer.from([0]).toString('base64');
  }

  const binCount = Math.min(256, Math.max(24, Math.round(durationSecs * 12)));
  const step = Math.max(1, Math.floor(totalSamples / binCount));
  const bins = Buffer.alloc(binCount);

  for (let i = 0; i < binCount; i++) {
    const start = i * step;
    const end = i === binCount - 1 ? totalSamples : Math.min(totalSamples, start + step);
    let peak = 0;
    for (let j = start; j < end; j++) {
      const sample = Math.abs(pcmBuffer.readInt16LE(j * 2));
      if (sample > peak) peak = sample;
    }
    bins[i] = Math.min(255, Math.round((peak / 32767) * 255));
  }

  return bins.toString('base64');
}

/**
 * Converts an MP3 buffer into OGG Opus plus duration and waveform metadata for Discord voice messages.
 */
async function convertMp3ToVoiceMessageData(mp3Buffer) {
  const [oggBuffer, pcmBuffer] = await Promise.all([
    runFfmpeg(
      ['-hide_banner', '-loglevel', 'error', '-f', 'mp3', '-i', 'pipe:0', '-c:a', 'libopus', '-b:a', '64k', '-vbr', 'on', '-f', 'ogg', 'pipe:1'],
      mp3Buffer
    ),
    runFfmpeg(
      ['-hide_banner', '-loglevel', 'error', '-f', 'mp3', '-i', 'pipe:0', '-f', 's16le', '-ac', '1', '-ar', '16000', 'pipe:1'],
      mp3Buffer
    ),
  ]);

  const rawDuration = pcmBuffer.length / (2 * 16000);
  const durationSecs = Math.max(0.1, Number(rawDuration.toFixed(2)));
  const waveform = buildWaveform(pcmBuffer, durationSecs);

  return { oggBuffer, durationSecs, waveform };
}

/**
 * Uploads and sends a native Discord voice message (IS_VOICE_MESSAGE) to a text channel.
 */
async function sendDiscordVoiceMessage(client, channelId, mp3Buffer, replyToMessageId = null) {
  const { oggBuffer, durationSecs, waveform } = await convertMp3ToVoiceMessageData(mp3Buffer);

  const uploadMeta = await client.rest.post(`/channels/${channelId}/attachments`, {
    body: {
      files: [
        {
          filename: 'voice-message.ogg',
          file_size: oggBuffer.length,
          id: '0',
        },
      ],
    },
  });

  const uploaded = uploadMeta?.attachments?.[0];
  if (!uploaded?.upload_url || !uploaded?.upload_filename) {
    throw new Error('Discord did not return an attachment upload URL.');
  }

  const uploadRes = await fetch(uploaded.upload_url, {
    method: 'PUT',
    headers: { 'Content-Type': 'audio/ogg' },
    body: oggBuffer,
  });
  if (!uploadRes.ok) {
    throw new Error(`Attachment upload failed (${uploadRes.status})`);
  }

  const body = {
    flags: MessageFlags.IsVoiceMessage,
    attachments: [
      {
        id: '0',
        filename: 'voice-message.ogg',
        uploaded_filename: uploaded.upload_filename,
        duration_secs: durationSecs,
        waveform,
      },
    ],
  };

  if (replyToMessageId) {
    body.message_reference = {
      message_id: replyToMessageId,
      fail_if_not_exists: false,
    };
    body.allowed_mentions = {
      replied_user: false,
    };
  }

  return client.rest.post(Routes.channelMessages(channelId), { body });
}

module.exports = {
  convertMp3ToVoiceMessageData,
  sendDiscordVoiceMessage,
};
