const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const config = require('../config');

const execFileAsync = promisify(execFile);

const WATERMARK_PATH = path.resolve(__dirname, '../../assets/watermark.png');

/** Exact available=true video models from GET /api/models */
const VIDEO_MODELS = [
  { id: 'kling01', name: 'Kling 01' },
  { id: 'kling16', name: 'Kling 1.6' },
  { id: 'kling20', name: 'Kling 2.0' },
  { id: 'kling21', name: 'Kling 2.1' },
  { id: 'kling25', name: 'Kling 2.5' },
  { id: 'kling25pro', name: 'Kling 2.5-pro' },
  { id: 'kling26', name: 'Kling 2.6' },
  { id: 'kling30', name: 'Kling 3.0' },
  { id: 'kling30omni', name: 'Kling 3.0-Omni' },
  { id: 'sd10pro', name: 'Seedance 1.0-pro' },
  { id: 'sd10fast', name: 'Seedance 1.0-pro-fast' },
  { id: 'sd10lite', name: 'Seedance 1.0-lite-i2v' },
  { id: 'sd15pro', name: 'Seedance 1.5-pro' },
  { id: 'viduq2', name: 'Vidu q2' },
  { id: 'viduq2pro', name: 'Vidu q2-pro' },
  { id: 'viduq2turbo', name: 'Vidu q2-turbo' },
  { id: 'viduq3', name: 'Vidu q3' },
  { id: 'viduq3pro', name: 'Vidu q3-pro' },
  { id: 'viduq3turbo', name: 'Vidu q3-turbo' },
  { id: 'hailuo02', name: 'Hailuo 02' },
  { id: 'hailuo23', name: 'Hailuo 2.3' },
  { id: 'hailuo23fast', name: 'Hailuo 2.3-fast' },
  { id: 'hunyuan15', name: 'Hunyuan 1.5' },
  { id: 'minimax10', name: 'MiniMax 1.0' },
  { id: 'oc20', name: 'OC 2.0' },
  { id: 'gv31', name: 'GV 3.1' },
  { id: 'gv31fast', name: 'GV 3.1-fast' },
  { id: 'jimeng3pro', name: 'Jimeng 3.0-pro' },
];

/** Exact available=true image models from GET /api/models */
const IMAGE_MODELS = [
  { id: 'qwenimg', name: 'Qwen 0925' },
  { id: 'gem25', name: 'GEM 2.5' },
  { id: 'gem30', name: 'GEM 3.0' },
  { id: 'gem31', name: 'GEM 3.1' },
  { id: 'hunyuan3', name: 'Hunyuan 3.0' },
  { id: 'dream4', name: 'Jimeng 4.0' },
  { id: 'mj7', name: 'Midjourney v7' },
  { id: 'seedream5lite', name: 'Seedream 5.0-lite' },
  { id: 'seedream45', name: 'Seedream 4.5' },
];

function findModel(input) {
  const clean = (input || '').trim().toLowerCase();
  return (
    VIDEO_MODELS.find(
      (m) => m.id.toLowerCase() === clean || m.name.toLowerCase() === clean
    ) || null
  );
}

function findImageModel(input) {
  const clean = (input || '').trim().toLowerCase();
  return (
    IMAGE_MODELS.find(
      (m) => m.id.toLowerCase() === clean || m.name.toLowerCase() === clean
    ) || null
  );
}

/**
 * Overlays the Mellstroy watermark badge with Sora 2-style corner jumping every 2.5 seconds.
 */
async function applySoraWatermark(inputVideoPath, outputVideoPath) {
  if (!fs.existsSync(WATERMARK_PATH)) {
    throw new Error(`Watermark file not found: ${WATERMARK_PATH}`);
  }

  const xExpr = "if(lt(mod(t,10),2.5),24,if(lt(mod(t,10),5),W-w-24,if(lt(mod(t,10),7.5),W-w-24,24)))";
  const yExpr = "if(lt(mod(t,10),2.5),24,if(lt(mod(t,10),5),H-h-24,if(lt(mod(t,10),7.5),24,H-h-24)))";

  const filterComplex =
    `[1:v]format=rgba,scale=230:-1[wm];` +
    `[0:v][wm]overlay=x='${xExpr}':y='${yExpr}':format=auto[outv]`;

  await execFileAsync('ffmpeg', [
    '-y',
    '-i',
    inputVideoPath,
    '-i',
    WATERMARK_PATH,
    '-filter_complex',
    filterComplex,
    '-map',
    '[outv]',
    '-map',
    '0:a?',
    '-c:v',
    'libx264',
    '-preset',
    'fast',
    '-crf',
    '22',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'copy',
    '-movflags',
    '+faststart',
    outputVideoPath,
  ]);
}

async function _pollVideoTask(baseUrl, headers, taskId, onProgress) {
  const maxAttempts = 120; // up to 8 minutes (4s interval)
  for (let i = 0; i < maxAttempts; i++) {
    await new Promise((r) => setTimeout(r, 4000));
    const res = await fetch(`${baseUrl}/api/status/${encodeURIComponent(taskId)}`, { headers });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Video status error (${res.status}): ${txt || res.statusText}`);
    }
    const data = await res.json();
    const status = String(data?.status || '').toLowerCase();

    if (typeof onProgress === 'function' && data?.progress !== undefined) {
      onProgress(Number(data.progress) || 0);
    }

    if (status === 'completed') {
      const url = data?.videoUrl || data?.imageUrl || data?.url;
      if (!url) {
        throw new Error('Generation completed, but result URL is missing in response.');
      }
      return url.startsWith('/') ? `${baseUrl}${url}` : url;
    }

    if (status === 'failed') {
      throw new Error(data?.error?.message || data?.error || data?.message || 'Video generation failed.');
    }
  }
  throw new Error('Video generation timed out.');
}

async function generateVideoWithWatermark({
  prompt,
  modelId,
  imageUrl,
  duration = 5,
  quality = '720P',
  aspectRatio = '16:9',
  onProgress,
}) {
  if (!config.video.baseUrl) {
    throw new Error('Не указан VIDEO_API_BASE_URL в .env.');
  }

  const headers = {
    Authorization: `Bearer ${config.video.apiKey}`,
    'Content-Type': 'application/json',
  };

  const payload = {
    model: modelId,
    prompt,
    duration,
    quality,
    aspectRatio,
  };
  if (imageUrl) {
    payload.imageUrl = imageUrl;
  }

  const response = await fetch(`${config.video.baseUrl}/api/generate`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Video API error (${response.status}): ${errText || response.statusText}`);
  }

  const data = await response.json();
  const taskId = data?.taskId || data?.id;
  if (!taskId) {
    throw new Error('Video API did not return taskId.');
  }

  const videoUrl = await _pollVideoTask(config.video.baseUrl, headers, taskId, onProgress);

  const videoRes = await fetch(videoUrl);
  if (!videoRes.ok) {
    throw new Error(`Failed to download generated video (${videoRes.status})`);
  }
  const rawBuf = Buffer.from(await videoRes.arrayBuffer());

  const tmpDir = os.tmpdir();
  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const rawPath = path.join(tmpDir, `raw_${stamp}.mp4`);
  const outPath = path.join(tmpDir, `wm_${stamp}.mp4`);

  fs.writeFileSync(rawPath, rawBuf);
  try {
    await applySoraWatermark(rawPath, outPath);
    return fs.readFileSync(outPath);
  } finally {
    fs.rmSync(rawPath, { force: true });
    fs.rmSync(outPath, { force: true });
  }
}

async function generateImage({
  prompt,
  modelId,
  imageUrl,
  quality = '2K',
  aspectRatio = '1:1',
  onProgress,
}) {
  if (!config.video.baseUrl) {
    throw new Error('Не указан VIDEO_API_BASE_URL в .env.');
  }

  const headers = {
    Authorization: `Bearer ${config.video.apiKey}`,
    'Content-Type': 'application/json',
  };

  const payload = {
    model: modelId,
    prompt,
    quality,
    aspectRatio,
  };
  if (imageUrl) {
    payload.imageUrl = imageUrl;
  }

  const response = await fetch(`${config.video.baseUrl}/api/generate-image`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Image API error (${response.status}): ${errText || response.statusText}`);
  }

  const data = await response.json();
  const taskId = data?.taskId || data?.id;
  if (!taskId) {
    throw new Error('Image API did not return taskId.');
  }

  const resultUrl = await _pollVideoTask(config.video.baseUrl, headers, taskId, onProgress);
  const imgRes = await fetch(resultUrl);
  if (!imgRes.ok) {
    throw new Error(`Failed to download generated image (${imgRes.status})`);
  }
  return Buffer.from(await imgRes.arrayBuffer());
}

module.exports = {
  VIDEO_MODELS,
  IMAGE_MODELS,
  findModel,
  findImageModel,
  applySoraWatermark,
  generateVideoWithWatermark,
  generateImage,
};
