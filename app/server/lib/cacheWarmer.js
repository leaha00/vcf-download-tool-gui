const fs = require('fs');
const { CLI_BIN, TOKEN_FILE } = require('./config');
const releaseCache = require('./releaseCache');
const listingCache = require('./listingCache');
const cacheSettings = require('./cacheSettings');
const { cliAtLeast, getCliVersion, invalidate: invalidateCliVersion } = require('./cliVersion');
const { listBinaries } = require('./binaries');
const { listArtifacts, ARTIFACT_CATEGORIES, ARTIFACT_COMPONENTS } = require('./artifacts');

// Fills lib/listingCache.js for every release the GUI offers, so no first
// click on a release/type ever waits on the CLI (1.5.2.4).
//
//   'missing' - boot, and after a sidebar Refresh finds new releases: only
//               entries not already cached are listed. A fully cached boot
//               makes no CLI call at all.
//   'full'    - the scheduled refresh and Settings' "Full refresh now":
//               re-scan the release tree and re-list everything.
//
// What gets listed mirrors exactly what the Type dropdown can request
// (routes.js builds the same cache keys): per release and SKU, the binaries
// types, plus on CLI >= 9.1.1 every OCI artifact component/category for 9.x
// releases. That is on the order of 100+ CLI calls, one at a time. They go
// through the CLI lock like everything else, which is first-in-first-out, so
// a download started meanwhile runs after the call in flight and the fill
// simply resumes once it finishes - no special pausing logic.
const SKUS = ['VCF', 'VVF'];
const ABORT_AFTER_CONSECUTIVE_FAILURES = 5; // no CLI / bad token / offline: don't churn through 100 failures

const status = {
  running: false,
  mode: null,
  phase: null, // 'releases' | 'listings'
  done: 0,
  total: 0,
  failed: 0,
  current: '',
  startedAt: null,
  finishedAt: null,
  error: null,
};

function getStatus() {
  return { ...status };
}

function isNineX(version) {
  return /^9\./.test(version);
}

async function buildTasks(releases) {
  // Never guess: an unknown version (a failed --version is cached ~30s) looks
  // like "old CLI" to cliAtLeast(), which would cache the wrong types and skip
  // every artifact. Retry once, then give up - the next boot/Refresh retries.
  let version = await getCliVersion();
  if (!version) {
    invalidateCliVersion();
    version = await getCliVersion();
  }
  if (!version) throw new Error('could not determine the CLI version - not filling the cache');
  const artifacts = await cliAtLeast('9.1.1');
  const binaryTypes = artifacts ? ['INSTALL', 'UPGRADE'] : ['BOTH', 'INSTALL', 'UPGRADE'];
  const tasks = [];
  for (const fam of releases) {
    for (const group of fam.groups) {
      if (cacheSettings.isDisabled(group.bucket)) continue; // user opted this release line out (Settings)
      for (const v of group.versions) {
        const version = v.vcfVersion;
        for (const sku of SKUS) {
          for (const type of binaryTypes) {
            tasks.push({
              kind: 'binaries',
              params: { version, sku, type },
              fetch: () => listBinaries({ version, sku, type }),
              label: `${version} ${sku} ${type}`,
            });
          }
          if (artifacts && isNineX(version)) {
            const filters = [
              ...ARTIFACT_COMPONENTS.map((c) => ({ component: c.key })),
              ...ARTIFACT_CATEGORIES.map((c) => ({ category: c.key })),
            ];
            for (const f of filters) {
              tasks.push({
                kind: 'artifacts',
                params: { version, sku, category: f.category, component: f.component },
                fetch: () => listArtifacts({ version, sku, ...f }),
                label: `${version} ${sku} ${f.component || f.category}`,
              });
            }
          }
        }
      }
    }
  }
  return tasks;
}

async function run(mode) {
  status.phase = 'releases';
  const { releases } = await releaseCache.getReleases({ forceRefresh: mode === 'full' });
  let tasks = await buildTasks(releases);
  if (mode === 'missing') tasks = tasks.filter((t) => !listingCache.has(t.kind, t.params));

  status.phase = 'listings';
  status.total = tasks.length;
  let consecutiveFailures = 0;
  for (const t of tasks) {
    status.current = t.label;
    try {
      await listingCache.get(t.kind, t.params, t.fetch, { forceRefresh: mode === 'full' });
      consecutiveFailures = 0;
    } catch (err) {
      status.failed++;
      if (++consecutiveFailures >= ABORT_AFTER_CONSECUTIVE_FAILURES) {
        throw new Error(`stopped after ${consecutiveFailures} failures in a row (last: ${err.message})`);
      }
    }
    status.done++;
  }
}

// Returns false (and does nothing) if a fill is already running.
function start(mode) {
  if (status.running) return false;
  Object.assign(status, {
    running: true, mode, phase: 'releases', done: 0, total: 0, failed: 0,
    current: '', startedAt: Date.now(), finishedAt: null, error: null,
  });
  run(mode)
    .catch((err) => {
      status.error = err.message;
      console.error(`cache ${mode} fill:`, err.message);
    })
    .finally(() => {
      status.running = false;
      status.current = '';
      status.finishedAt = Date.now();
    });
  return true;
}

// Boot: only when a CLI and activation code exist, and only the gaps.
function startIfNeeded() {
  if (!fs.existsSync(CLI_BIN) || !fs.existsSync(TOKEN_FILE)) return false;
  return start('missing');
}

module.exports = { start, startIfNeeded, getStatus };
