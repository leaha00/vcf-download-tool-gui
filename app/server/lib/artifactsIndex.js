const fs = require('fs');
const path = require('path');
const { DEPOT_DIR } = require('./config');
const { matchesVersion } = require('./depotIndex');
const { parseSize } = require('./sizeUtils');

// CLI >= 9.1.1 `artifacts download` writes each workload component under
// <depot>/PROD/COMP/<COMPONENT>/ - where <COMPONENT> is the internal enum
// shown in the "Component" column of `artifacts list` (SUPERVISOR_SERVICE_
// ARGOCD, SUPERVISOR_SERVICE_HARBOR, VKR, ...), NOT the friendly name. A
// component directory holds, all carrying the component-version in the
// name:
//   - <name>-<version>-<build>.json        (OCI-metadata anchor)
//   - <name>-<version>-<build>.yml/.yaml   (one or more manifests)
//   - <name>-<version>-<build>-images/     (present only when the component
//       ships OCI images) containing <bundle>.tar plus .tar.bundlesha and
//       .tar.sha256 sidecars. imgpkg writes .tar.bundlesha first and
//       .tar.sha256 last, so ".tar + .tar.sha256 both present" is the
//       "image fully pulled" signal.
//
// This is a separate scan from depotIndex.js (which is deliberately
// file-only and tuned for the binaries layout) so neither has to carry the
// other's edge cases.
const COMP_ROOT = path.join(DEPOT_DIR, 'PROD', 'COMP');
const CACHE_TTL_MS = 2 * 60 * 1000;

let cache = null; // { fetchedAt, byComponent: Map<string, CompDir> }
let inflight = null;

// CompDir: { files: string[], imageDirs: [{ name, hasTar, hasSha }] }
async function scanComp(compDir) {
  let entries;
  try {
    entries = await fs.promises.readdir(compDir, { withFileTypes: true });
  } catch (err) {
    return { files: [], imageDirs: [] };
  }

  const files = [];
  const imageDirs = [];
  // .json OCI-metadata anchors that actually reference OCI images (they name
  // the vcf.packages.broadcom.com registry). Their presence means the
  // component isn't fully downloaded until its -images dir has the tar.
  const ociJsonFiles = [];
  await Promise.all(
    entries.map(async (e) => {
      if (e.isFile()) {
        files.push(e.name);
        if (e.name.endsWith('.json')) {
          try {
            const txt = await fs.promises.readFile(path.join(compDir, e.name), 'utf8');
            if (txt.includes('packages.broadcom.com')) ociJsonFiles.push(e.name);
          } catch (err) {
            /* unreadable - treat as non-OCI */
          }
        }
        return;
      }
      if (e.isDirectory() && e.name.endsWith('-images')) {
        let inner = [];
        try {
          inner = await fs.promises.readdir(path.join(compDir, e.name));
        } catch (err) {
          inner = [];
        }
        imageDirs.push({
          name: e.name,
          hasTar: inner.some((n) => n.endsWith('.tar')),
          hasSha: inner.some((n) => n.endsWith('.tar.sha256')),
        });
      }
    })
  );
  const builds = await scanBuildDirs(compDir, entries);
  const folders = await scanItemFolders(compDir, entries);
  return { files, imageDirs, ociJsonFiles, builds, folders };
}

// Some components (VCF_CONSUMPTION_CLI, VCF_CONSUMPTION_CLI_PLUGINS) are not
// laid out flat: they live in <COMP>/v<release>/<build>/..., e.g.
//   VCF_CONSUMPTION_CLI/v9.1.1.0/25662425/linux/amd64/{vcf-cli.tar.gz,sha256sum.txt}
//   VCF_CONSUMPTION_CLI_PLUGINS/v9.1.1.0/25665404/<name>.json + -images/
// and the file names inside don't carry the row's version (the plugin bundle
// there is named ...9.1.1.0100.25793136 under build dir 25665404). So they are
// matched by build number: Map<buildNumber, { dir, files[], imageDirs[],
// ociJsonFiles[], platformDirs: [{ hasArchive, hasSha }] }>.
async function scanBuildDirs(compDir, entries) {
  const builds = new Map();
  for (const rel of entries.filter((e) => e.isDirectory() && /^v\d/.test(e.name))) {
    let kids;
    try {
      kids = await fs.promises.readdir(path.join(compDir, rel.name), { withFileTypes: true });
    } catch (err) {
      continue;
    }
    for (const k of kids.filter((e) => e.isDirectory() && /^\d+$/.test(e.name))) {
      const buildDir = path.join(compDir, rel.name, k.name);
      const b = { dir: `${rel.name}/${k.name}`, files: [], imageDirs: [], ociJsonFiles: [], platformDirs: [] };
      await walkBuildDir(buildDir, b, 0);
      builds.set(k.name, b);
    }
  }
  return builds;
}

async function walkBuildDir(dir, b, depth) {
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    return;
  }
  const names = entries.filter((e) => e.isFile()).map((e) => e.name);
  // <os>/<arch> leaf: a sha256sum.txt next to the archive it describes.
  if (names.includes('sha256sum.txt')) {
    b.platformDirs.push({ hasSha: true, hasArchive: names.some((n) => n !== 'sha256sum.txt') });
  }
  for (const e of entries) {
    if (e.isFile()) {
      if (e.name === 'sha256sum.txt') continue;
      b.files.push(e.name);
      if (e.name.endsWith('.json')) {
        try {
          const txt = await fs.promises.readFile(path.join(dir, e.name), 'utf8');
          if (txt.includes('packages.broadcom.com')) b.ociJsonFiles.push(e.name);
        } catch (err) {
          /* unreadable - treat as non-OCI */
        }
      }
    } else if (e.isDirectory()) {
      if (e.name.endsWith('-images')) {
        let inner = [];
        try {
          inner = await fs.promises.readdir(path.join(dir, e.name));
        } catch (err) {
          inner = [];
        }
        b.imageDirs.push({
          name: e.name,
          hasTar: inner.some((n) => n.endsWith('.tar')),
          hasSha: inner.some((n) => n.endsWith('.tar.sha256')),
        });
      } else if (depth < 3) {
        await walkBuildDir(path.join(dir, e.name), b, depth + 1);
      }
    }
  }
}

// Folder-per-item components (SUPERVISOR: supervisor-9.1.2.0-25946533/,
// VKR: ob-25439943-photon-5-amd64-v1.35.5---vmware.1-vkr.1/). Each folder
// carries a VCSP item.json whose files[] {name,size} is exactly what the
// folder should hold, so a folder is complete when every listed file is on
// disk at its listed size - no per-component knowledge, and a release with
// a different set of variants (an OS image dropped or added) needs no change.
// -> [{ name, complete, bytes }]
async function scanItemFolders(compDir, entries) {
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.endsWith('-images') || /^v\d/.test(e.name)) continue;
    const dir = path.join(compDir, e.name);
    let item;
    try {
      item = JSON.parse(await fs.promises.readFile(path.join(dir, 'item.json'), 'utf8'));
    } catch (err) {
      continue; // no (readable) item.json - not this layout
    }
    const wanted = Array.isArray(item.files) ? item.files : [];
    let complete = wanted.length > 0;
    let bytes = 0;
    for (const f of wanted) {
      try {
        const st = await fs.promises.stat(path.join(dir, f.name));
        bytes += st.size;
        if (typeof f.size === 'number' && st.size !== f.size) complete = false;
      } catch (err) {
        complete = false;
      }
    }
    out.push({ name: e.name, complete, bytes });
  }
  return out;
}

// Folder-name suffixes a row version can appear as:
//   9.1.2.0.25946533      -> 9.1.2.0-25946533        (supervisor-<that>)
//   1.35.5+vmware.1-vkr.1 -> v1.35.5---vmware.1-vkr.1 (ob-<n>-<os>-<arch>-<that>)
function folderSuffixes(version) {
  const v = String(version || '');
  const out = [`v${v.replace(/\+/g, '---')}`];
  const parts = v.split('.');
  if (parts.length >= 5 && /^\d+$/.test(parts[parts.length - 1])) {
    out.push(`${parts.slice(0, -1).join('.')}-${parts[parts.length - 1]}`);
  }
  return out;
}

// 'downloaded' | 'partial' | null (no folder for this version). Every folder
// for the version must be complete; and when the row's catalog size is known,
// what is on disk must be at least 90% of it (catches a missing variant -
// e.g. 2 of 3 VKR OS images - without needing to know the variant list; the
// catalog size is not exact for every component, hence the margin).
function folderState(comp, version, rowSize) {
  if (!comp.folders || comp.folders.length === 0) return null;
  const suffixes = folderSuffixes(version);
  const hits = comp.folders.filter((f) => suffixes.some((sfx) => f.name.endsWith(sfx)));
  if (hits.length === 0) return null;
  if (!hits.every((f) => f.complete)) return 'partial';
  const expected = parseSize(rowSize);
  const have = hits.reduce((n, f) => n + f.bytes, 0);
  if (expected > 0 && have < expected * 0.9) return 'partial';
  return 'downloaded';
}

// Build number of a row version like 9.1.1.0.25662425 / 9.1.1.0100.25746586
// (last segment, only when the version has 5 segments).
function buildOf(version) {
  const parts = String(version || '').split('.');
  return parts.length >= 5 && /^\d+$/.test(parts[parts.length - 1]) ? parts[parts.length - 1] : null;
}

async function scan() {
  const byComponent = new Map();
  let entries;
  try {
    entries = await fs.promises.readdir(COMP_ROOT, { withFileTypes: true });
  } catch (err) {
    return { fetchedAt: Date.now(), byComponent };
  }

  await Promise.all(
    entries
      .filter((e) => e.isDirectory())
      .map(async (e) => {
        byComponent.set(e.name, await scanComp(path.join(COMP_ROOT, e.name)));
      })
  );
  return { fetchedAt: Date.now(), byComponent };
}

async function getIndex({ forceRefresh = false } = {}) {
  const fresh = cache && Date.now() - cache.fetchedAt < CACHE_TTL_MS;
  if (fresh && !forceRefresh) return cache;

  if (!inflight) {
    inflight = scan().finally(() => {
      inflight = null;
    });
  }
  cache = await inflight;
  return cache;
}

function invalidate() {
  cache = null;
}

// 'downloaded' - metadata present, and every matching -images dir has a
//                completed .tar (+ .tar.sha256)
// 'partial'    - some but not all of the above (interrupted / in progress)
// 'none'       - nothing for this component-version on disk
function artifactState(index, component, version, rowSize) {
  if (!component || !version) return 'none';
  const comp = index.byComponent.get(component);
  if (!comp) return 'none';

  const byFolder = folderState(comp, version, rowSize);
  if (byFolder) return byFolder;

  const build = buildOf(version);
  let nested = build && comp.builds && comp.builds.get(build);
  // A bundle can sit under another row's build dir with its own full version
  // in the file name (plugins 9.1.1.0100.25793136 under build 25665404).
  if (!nested && build && comp.builds) {
    for (const b of comp.builds.values()) {
      if (b.files.some((f) => matchesVersion(f, version))) { nested = b; break; }
    }
  }
  if (nested) return nestedState(nested);

  // Any version-matching file that isn't a checksum sidecar counts as
  // "the component's own content is here" (json/yml manifests, or a plain
  // appliance image for e.g. DSM). Same presence-based limitation as the
  // binaries index - a half-written large file still reads as present.
  const contentFiles = comp.files.filter(
    (f) => matchesVersion(f, version) && !/\.(sha256|bundlesha)$/i.test(f)
  );
  const imageDirs = comp.imageDirs.filter((d) => matchesVersion(d.name, version));
  const ociExpected = comp.ociJsonFiles.some((f) => matchesVersion(f, version));

  if (contentFiles.length === 0 && imageDirs.length === 0) return 'none';

  // A component that declares OCI images (its .json names the registry) is
  // only "downloaded" once a matching -images dir holds the completed
  // <bundle>.tar (imgpkg writes .tar.bundlesha first, .tar.sha256 last).
  if (ociExpected) {
    const imagesComplete = imageDirs.length > 0 && imageDirs.every((d) => d.hasTar && d.hasSha);
    return contentFiles.length > 0 && imagesComplete ? 'downloaded' : 'partial';
  }

  // No OCI images declared - metadata-only, or a plain file download.
  const imagesInProgress = imageDirs.some((d) => !(d.hasTar && d.hasSha));
  return contentFiles.length > 0 && !imagesInProgress ? 'downloaded' : 'partial';
}

function nestedState(b) {
  if (b.platformDirs.length > 0 && b.platformDirs.some((p) => !p.hasArchive)) return 'partial';
  if (b.files.length === 0 && b.imageDirs.length === 0) return 'none';
  if (b.ociJsonFiles.length > 0) {
    const ok = b.imageDirs.length > 0 && b.imageDirs.every((d) => d.hasTar && d.hasSha);
    return ok ? 'downloaded' : 'partial';
  }
  return b.imageDirs.every((d) => d.hasTar && d.hasSha) ? 'downloaded' : 'partial';
}

// Remove every file whose name carries `version` under
// <depot>/PROD/COMP/<component>/, plus any matching *-images directory.
// Flat + version-boundary matched (see matchesVersion), so it only touches
// the selected component-version and never a sibling build.
async function deleteArtifacts(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('At least one artifact is required');
  }

  const removed = [];
  const errors = [];

  for (const it of items) {
    if (!it || !it.component || !it.version) continue;
    const compDir = path.join(COMP_ROOT, it.component);

    // Folder-per-item layout (SUPERVISOR, VKR): remove every folder of this version.
    {
      const sfx = folderSuffixes(it.version);
      let ents = [];
      try {
        ents = await fs.promises.readdir(compDir, { withFileTypes: true });
      } catch (err) {
        ents = [];
      }
      let hit = false;
      for (const e of ents) {
        if (!e.isDirectory() || !sfx.some((x) => e.name.endsWith(x))) continue;
        if (!fs.existsSync(path.join(compDir, e.name, 'item.json'))) continue;
        hit = true;
        try {
          await fs.promises.rm(path.join(compDir, e.name), { recursive: true, force: true });
          removed.push({ component: it.component, file: e.name, bytes: 0 });
        } catch (err) {
          errors.push({ file: e.name, error: err.message });
        }
      }
      if (hit) continue;
    }

    // Build-dir layout (VCF_CONSUMPTION_CLI*): remove <v<release>/<build>>, and
    // the v<release> dir too once nothing but its buildInfo.json is left.
    const build = buildOf(it.version);
    if (build) {
      let rels = [];
      try {
        rels = await fs.promises.readdir(compDir, { withFileTypes: true });
      } catch (err) {
        rels = [];
      }
      let hit = false;
      for (const rel of rels.filter((e) => e.isDirectory() && /^v\d/.test(e.name))) {
        const target = path.join(compDir, rel.name, build);
        if (!fs.existsSync(target)) continue;
        hit = true;
        try {
          await fs.promises.rm(target, { recursive: true, force: true });
          removed.push({ component: it.component, file: `${rel.name}/${build}`, bytes: 0 });
          const left = await fs.promises.readdir(path.join(compDir, rel.name));
          if (left.every((n) => n === 'buildInfo.json')) {
            await fs.promises.rm(path.join(compDir, rel.name), { recursive: true, force: true });
          }
        } catch (err) {
          errors.push({ file: `${rel.name}/${build}`, error: err.message });
        }
      }
      if (hit) continue;
    }

    let entries;
    try {
      entries = await fs.promises.readdir(compDir, { withFileTypes: true });
    } catch (err) {
      continue; // component dir already gone
    }

    for (const e of entries) {
      if (!matchesVersion(e.name, it.version)) continue;
      const target = path.join(compDir, e.name);
      try {
        const stat = await fs.promises.stat(target);
        await fs.promises.rm(target, { recursive: true, force: true });
        removed.push({ component: it.component, file: e.name, bytes: stat.isFile() ? stat.size : 0 });
      } catch (err) {
        if (err.code !== 'ENOENT') errors.push({ file: e.name, error: err.message });
      }
    }
  }

  return { removed, errors };
}

module.exports = { getIndex, invalidate, artifactState, deleteArtifacts, COMP_ROOT };
