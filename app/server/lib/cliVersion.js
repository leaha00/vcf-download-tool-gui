const { runCli } = require('./cliRunner');

// Since the CLI is uploaded by the user rather than shipped with this image,
// we can't assume anything about its internal file layout - ask the binary
// itself via --version rather than reading conf/tool-version.txt.
//
// A successful answer is kept until cliInstall.js calls invalidate() on a
// reinstall - the only way the CLI can change. It used to expire every 15
// min, and the re-check (a CLI spawn) then queued behind a running download,
// stalling every route that gates on cliAtLeast(). Failures (CLI not
// installed yet, broken) are cached only briefly so a fix shows up quickly.
const SUCCESS_TTL_MS = Infinity;
const FAILURE_TTL_MS = 30 * 1000;

let cache = null; // { value, fetchedAt, ttl }

async function getCliVersion() {
  if (cache && Date.now() - cache.fetchedAt < cache.ttl) {
    return cache.value;
  }

  let value = null;
  try {
    const { stdout } = await runCli(['--version'], { requireToken: false, ceip: false, timeoutMs: 60000 });
    // Banner prints "Version: 9.1.0.0400.25570101" (vcf-version + trailing
    // build number) - the GUI only wants the vcf-version part.
    const match = /^Version:\s*(\S+)/m.exec(stdout);
    if (match) value = match[1].split('.').slice(0, 4).join('.');
  } catch (err) {
    console.error('CLI --version failed:', err && err.message);
    value = null;
  }

  cache = { value, fetchedAt: Date.now(), ttl: value ? SUCCESS_TTL_MS : FAILURE_TTL_MS };
  return value;
}

function invalidate() {
  cache = null;
}

function versionKey(v) {
  return String(v)
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
}

function compareVersions(a, b) {
  const ka = versionKey(a);
  const kb = versionKey(b);
  for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
    const diff = (ka[i] || 0) - (kb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

// True when the installed CLI is at least `version`. An undetectable CLI
// (not installed, broken, --version unparseable) returns false - callers
// gate newer-CLI behaviour on this, so "unknown" means "assume old".
async function cliAtLeast(version) {
  const current = await getCliVersion();
  return !!current && compareVersions(current, version) >= 0;
}

module.exports = { getCliVersion, invalidate, cliAtLeast, compareVersions };
