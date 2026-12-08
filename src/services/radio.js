const RADIO_BASE_URL = 'https://burmalda.wtf';
const CACHE_TTL_MS = 3 * 60 * 1000;

let cachedTracks = [];
let cacheTimestamp = 0;

function buildTrackUrl(src) {
  const cleanSrc = String(src || '').replace(/^\/+/, '');
  const encodedPath = cleanSrc
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${RADIO_BASE_URL}/${encodedPath}`;
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

async function getRadioTracks(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedTracks.length > 0 && now - cacheTimestamp < CACHE_TTL_MS) {
    return cachedTracks;
  }

  const res = await fetch(`${RADIO_BASE_URL}/api/tracks`);
  if (!res.ok) {
    throw new Error(`Не удалось загрузить плейлист burmalda.wtf (${res.status})`);
  }

  const data = await res.json();
  const list = Array.isArray(data) ? data : data?.tracks || [];
  cachedTracks = list
    .filter((item) => item && item.src)
    .map((item) => ({
      id: item.id,
      title: item.title || item.slug || 'Без названия',
      artist: item.artist || 'burmalda.fm',
      dur: Number(item.dur) || 0,
      src: item.src,
      slug: item.slug || String(item.id),
      url: buildTrackUrl(item.src),
    }));
  cacheTimestamp = now;
  return cachedTracks;
}

function findTrackIndex(tracks, query) {
  if (!query) return -1;
  const q = query.trim().toLowerCase();
  return tracks.findIndex(
    (t) =>
      String(t.slug).toLowerCase() === q ||
      String(t.id) === q ||
      t.title.toLowerCase().includes(q)
  );
}

module.exports = {
  RADIO_BASE_URL,
  getRadioTracks,
  findTrackIndex,
  formatDuration,
};
