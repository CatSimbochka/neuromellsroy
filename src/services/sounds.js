const fs = require('fs');
const path = require('path');

const SOUNDS_DIR = path.resolve(__dirname, '../../assets/sounds');
const ALLOWED_EXT = new Set(['.mp3', '.wav', '.ogg', '.flac', '.m4a', '.webm']);

if (!fs.existsSync(SOUNDS_DIR)) {
  fs.mkdirSync(SOUNDS_DIR, { recursive: true });
}

function listSounds() {
  if (!fs.existsSync(SOUNDS_DIR)) return [];
  return fs
    .readdirSync(SOUNDS_DIR)
    .filter((file) => ALLOWED_EXT.has(path.extname(file).toLowerCase()))
    .map((file) => ({
      name: path.basename(file, path.extname(file)),
      fileName: file,
      filePath: path.join(SOUNDS_DIR, file),
    }));
}

function findSound(input) {
  const clean = (input || '').trim().toLowerCase();
  return (
    listSounds().find(
      (s) => s.name.toLowerCase() === clean || s.fileName.toLowerCase() === clean
    ) || null
  );
}

module.exports = {
  SOUNDS_DIR,
  listSounds,
  findSound,
};
