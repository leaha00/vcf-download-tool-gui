// New depot files/folders take the permissions of the depot root (1.5.2.16).
//
// POSIX/NFS has no "inherit from the parent": a new file gets the creator's
// uid and (requested mode & ~umask). So whatever writes into DEPOT_DIR gets a
// umask derived from DEPOT_DIR's own mode, read fresh each time (change the
// root's mode and the next download follows, no restart). Files are requested
// as 666 and directories as 777, so root 777 -> 666/777, 775 -> 664/775,
// 755 -> 644/755, 700 -> 600/700: the root's bits, files without x.
//
// Scoped to the depot ONLY - it is NOT a process-wide umask, so the state
// under TOKEN_DIR keeps its normal modes. Two writers use it:
//   - the CLI (downloads, catalog metadata): spawned through `sh -c 'umask'`
//     (cliSpawnArgs), because Node can't set a child's umask;
//   - the internal upload route: chmods its one new file (fileModeFor).
//
// What it can't do: ownership. An unprivileged process can't chown, so files
// stay owned by the app's uid (1500); with setgid on the root the group
// follows too. For ownership use the NFS export's mapall user or an ACL with
// inheritance (README "Permissions").
const fs = require('fs');
const { DEPOT_DIR, CLI_BIN } = require('./config');

// Umask for the depot's current root mode, or null if it can't be read
// (then the caller leaves the default umask alone).
function depotUmask() {
  try {
    return 0o777 & ~(fs.statSync(DEPOT_DIR).mode & 0o777);
  } catch (e) {
    return null;
  }
}

// [command, args] that runs CLI_BIN with the depot umask.
function cliSpawnArgs(args) {
  const mask = depotUmask();
  if (mask === null) return [CLI_BIN, args];
  return ['/bin/sh', ['-c', 'umask "$0" && exec "$@"', mask.toString(8).padStart(3, '0'), CLI_BIN, ...args]];
}

// Mode for a new regular file under the depot, or null to leave it alone.
function fileModeFor() {
  const mask = depotUmask();
  return mask === null ? null : 0o666 & ~mask;
}

module.exports = { depotUmask, cliSpawnArgs, fileModeFor };
