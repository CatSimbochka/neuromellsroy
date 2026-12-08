const fs = require('fs');
const { Readable } = require('stream');
const { createAudioResource, AudioPlayerStatus } = require('@discordjs/voice');

function downsample48kStereoTo16kMono(pcm48kStereo) {
  const bytesPerStereoFrame = 4;
  const stride = 3; // 48000 / 16000 = 3
  const totalFrames = Math.floor(pcm48kStereo.length / bytesPerStereoFrame);
  const outFrames = Math.floor(totalFrames / stride);
  const out = Buffer.allocUnsafe(outFrames * 2);

  for (let i = 0; i < outFrames; i++) {
    let sum = 0;
    const baseFrame = i * stride;
    for (let k = 0; k < stride; k++) {
      const offset = (baseFrame + k) * bytesPerStereoFrame;
      const left = pcm48kStereo.readInt16LE(offset);
      const right = pcm48kStereo.readInt16LE(offset + 2);
      sum += (left + right) * 0.5;
    }
    const avg = Math.max(-32768, Math.min(32767, Math.round(sum / stride)));
    out.writeInt16LE(avg, i * 2);
  }

  return out;
}

function computeRmsEnergy(pcmBuffer) {
  const sampleCount = Math.floor(pcmBuffer.length / 2);
  if (sampleCount === 0) return 0;

  let sumSquares = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = pcmBuffer.readInt16LE(i * 2) / 32768;
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / sampleCount);
}

function _playResource(player, resource, session = null) {
  return new Promise((resolve, reject) => {
    if (session?.destroyed) {
      resolve();
      return;
    }

    if (session) {
      session.currentResource = resource;
    }

    let settled = false;
    let timeoutId = null;

    const onSessionDestroy = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const cleanup = () => {
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (session && session.currentResource === resource) {
        session.currentResource = null;
      }
      if (session?.destroyWaiters) {
        session.destroyWaiters.delete(onSessionDestroy);
      }
      player.off(AudioPlayerStatus.Idle, onIdle);
      player.off('error', onError);
      resource.playStream?.off('error', onError);
    };

    const onIdle = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    if (session?.destroyWaiters) {
      session.destroyWaiters.add(onSessionDestroy);
    }

    timeoutId = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        player.stop(true);
      } catch {
        // ignore
      }
      resolve();
    }, 180_000);

    player.once(AudioPlayerStatus.Idle, onIdle);
    player.once('error', onError);
    resource.playStream?.once('error', onError);
    player.play(resource);
  });
}

function playMp3Buffer(player, mp3Buffer, volume = 1.0, session = null) {
  if (!Buffer.isBuffer(mp3Buffer) || mp3Buffer.length === 0) {
    return Promise.reject(new Error('Empty audio buffer'));
  }
  const inputStream = Readable.from(mp3Buffer);
  inputStream.on('error', (err) => console.error('[Audio] Input stream error:', err));
  const resource = createAudioResource(inputStream, { inlineVolume: true });
  resource.volume?.setVolume(volume);
  return _playResource(player, resource, session);
}

function playAudioFile(player, filePath, volume = 1.0, session = null) {
  const resource = createAudioResource(fs.createReadStream(filePath), { inlineVolume: true });
  resource.volume?.setVolume(volume);
  return _playResource(player, resource, session);
}

async function playAudioUrl(player, url, volume = 1.0, session = null) {
  const res = await fetch(url);
  if (!res.ok || !res.body) {
    throw new Error(`Audio stream HTTP ${res.status}`);
  }
  const stream = Readable.fromWeb(res.body);
  stream.on('error', (err) => console.error('[Audio] Stream error:', err));
  const resource = createAudioResource(stream, { inlineVolume: true });
  resource.volume?.setVolume(volume);
  return _playResource(player, resource, session);
}

module.exports = {
  downsample48kStereoTo16kMono,
  computeRmsEnergy,
  playMp3Buffer,
  playAudioFile,
  playAudioUrl,
};
