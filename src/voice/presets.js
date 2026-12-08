const fs = require('fs');
const path = require('path');

const PRESETS_FILE = path.resolve(__dirname, '../../presets.json');

/** @type {Array<{ id: string, type: 'voice' | 'phrase' | 'tts', name: string, value: string, mood?: string, authorId: string }>} */
let presets = [];

function _load() {
  try {
    if (fs.existsSync(PRESETS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(PRESETS_FILE, 'utf8'));
      if (Array.isArray(parsed)) {
        presets = parsed;
      }
    }
  } catch (err) {
    console.warn('[Presets] Failed to load presets.json:', err.message);
  }
}

function _save() {
  try {
    fs.writeFileSync(PRESETS_FILE, JSON.stringify(presets, null, 2), 'utf8');
  } catch (err) {
    console.warn('[Presets] Failed to save presets.json:', err.message);
  }
}

_load();

function listPresets(filterType = 'all') {
  if (!filterType || filterType === 'all') {
    return presets;
  }
  return presets.filter((p) => p.type === filterType);
}

function findPresetByNameOrId(input, filterType = 'all') {
  const clean = (input || '').trim().toLowerCase();
  const pool = listPresets(filterType);
  return (
    pool.find((p) => p.id === input || p.name.toLowerCase() === clean) || null
  );
}

function savePreset({ type, name, value, mood = 'neutral', authorId }) {
  const cleanName = name.trim();
  const cleanValue = value.trim();
  const existingIdx = presets.findIndex(
    (p) => p.type === type && p.name.toLowerCase() === cleanName.toLowerCase()
  );

  const entry = {
    id: `${type}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    type,
    name: cleanName,
    value: cleanValue,
    mood: type === 'tts' ? mood : undefined,
    authorId,
  };

  if (existingIdx >= 0) {
    entry.id = presets[existingIdx].id;
    presets[existingIdx] = entry;
  } else {
    presets.push(entry);
  }

  _save();
  return entry;
}

function deletePreset(nameOrId) {
  const clean = (nameOrId || '').trim().toLowerCase();
  const idx = presets.findIndex(
    (p) => p.id === nameOrId || p.name.toLowerCase() === clean
  );
  if (idx < 0) return null;
  const [removed] = presets.splice(idx, 1);
  _save();
  return removed;
}

module.exports = {
  listPresets,
  findPresetByNameOrId,
  savePreset,
  deletePreset,
};
