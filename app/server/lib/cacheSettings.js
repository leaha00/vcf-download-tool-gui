const fs = require('fs');
const { CACHE_SETTINGS_FILE } = require('./config');

// Which release lines the background cache fill (lib/cacheWarmer.js) skips.
// "Disabled" only means not pre-cached or re-listed on a schedule: the release
// stays browsable, listed (and cached) on first click, and "Refresh list"
// still works. Keyed by release line (bucket): "9.1.2", "9.0.0", "5.2".
//
// Until the user saves a choice, every pre-9 line (5.x - EOL, a waste to
// re-list weekly) is disabled by default; once saved, the saved list wins and
// newly appearing releases are enabled.
const BUCKET_RE = /^\d+(\.\d+){1,2}$/;

function isPre9(bucket) {
  return Number(bucket.split('.')[0]) < 9;
}

let saved = load(); // string[] | null (null = never saved)

function load() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CACHE_SETTINGS_FILE, 'utf8'));
    return Array.isArray(parsed.disabled) ? parsed.disabled.filter((b) => BUCKET_RE.test(b)) : null;
  } catch (err) {
    return null;
  }
}

function isDisabled(bucket) {
  return saved ? saved.includes(bucket) : isPre9(bucket);
}

// `known` = every release line the tree currently lists, so the default can
// be reported explicitly to the UI.
function getSettings(known = []) {
  return { customised: saved !== null, disabled: saved || known.filter(isPre9) };
}

function setDisabled(list) {
  if (!Array.isArray(list) || !list.every((b) => typeof b === 'string' && BUCKET_RE.test(b))) {
    throw new Error('disabled must be a list of release lines like "9.0.0" or "5.2"');
  }
  saved = [...new Set(list)];
  try {
    fs.writeFileSync(CACHE_SETTINGS_FILE, JSON.stringify({ disabled: saved }, null, 2));
  } catch (err) {
    throw new Error(`Could not save: ${err.message}`);
  }
  return getSettings();
}

module.exports = { isDisabled, getSettings, setDisabled };
