/**
 * Conversion quarantine: helpers that let a conversion write into a
 * scratch directory and atomically promote the result(s) to the live
 * `chartPath`. A Signal K crash during conversion leaves a stale dir
 * inside `<workDir>/in-progress/`; `sweepStaleQuarantineDirs()` wipes
 * any leftover at startup so the user's chart library is never
 * polluted with half-built `.mbtiles` files.
 *
 * Design notes:
 *
 * - One subdir per chart number (`<workDir>/in-progress/<chartNumber>/`).
 *   Multiple concurrent conversions of the same chartNumber can't
 *   collide because `cpuBudget.maxConcurrentConversions` is 1, but the
 *   subdir layout still keeps things tidy under inspection. Download
 *   jobs run concurrently (up to 3), so they use
 *   `makeUniqueQuarantineDir` — a per-job suffix — instead of the
 *   name-keyed variant.
 *
 * - `promote()` uses `fs.promises.rename` first (atomic when both
 *   sides are on the same filesystem) and falls back to copy+unlink
 *   when they are not: the container engine works in the data dir,
 *   and `chartPath` may be a USB disk or NFS.
 *
 * - The promotion target dir (subfolder under chartPath) is created
 *   recursively; the converter itself doesn't need to know how the
 *   final landing location is shaped.
 */

import fs from 'fs';
import path from 'path';
import { makeContainerWritable } from './container-fs.js';

const QUARANTINE_ROOT_NAME = 'in-progress';

/**
 * Quarantine dirs created in this *process* lifetime that haven't been
 * cleaned up yet. Module-level on purpose: a plugin restart (config save)
 * re-runs `start()` — and its `sweepStaleQuarantineDirs()` call — while
 * downloads and conversions from the previous plugin lifecycle are still
 * running (`downloadManager` is a module singleton, converter promises
 * aren't cancelled). The sweep must not delete those live workspaces;
 * only dirs left by a previous *server* process (registry empty after a
 * real restart) are stale.
 */
const activeQuarantineDirs = new Set<string>();

/**
 * Resolve `<workDir>/in-progress/<chartNumber>/` and create it. Idempotent.
 * Returns the absolute path so the caller can pass it as the converter's
 * `chartsDir` argument and the converter writes there instead of into the
 * live chart library.
 */
export function makeQuarantineDir(workDir: string, chartNumber: string): string {
  const dir = path.join(workDir, QUARANTINE_ROOT_NAME, sanitizeIdSegment(chartNumber));
  fs.mkdirSync(dir, { recursive: true });
  makeContainerWritable(dir);
  activeQuarantineDirs.add(dir);
  return dir;
}

/**
 * Like `makeQuarantineDir`, but with a per-call unique suffix so concurrent
 * jobs staging under the same display name can never share (and therefore
 * never delete) each other's workspace. Download jobs need this: the
 * download manager runs up to 3 jobs at once, and each job's completion
 * (or failure) listener wipes its quarantine dir — with a name-keyed dir,
 * the first job to finish would rm -rf the directory a second job with the
 * same chart name was still extracting into.
 */
export function makeUniqueQuarantineDir(workDir: string, base: string): string {
  const root = path.join(workDir, QUARANTINE_ROOT_NAME);
  fs.mkdirSync(root, { recursive: true });
  // mkdtemp's exclusive create guarantees uniqueness even for two calls in
  // the same instant. Truncate the sanitized base so the whole segment
  // (base + '-' + 6 random chars) stays well under sanitizeIdSegment's
  // 64-char cap.
  const prefix = `${sanitizeIdSegment(base).slice(0, 40)}-`;
  const dir = fs.mkdtempSync(path.join(root, prefix));
  makeContainerWritable(dir);
  activeQuarantineDirs.add(dir);
  return dir;
}

/**
 * Promote every file the converter produced from the quarantine
 * dir into `targetDir` (subfolder under chartPath). Failure is
 * **all-or-nothing**: if any file fails to move, every file that
 * was already moved this call is rolled back to the quarantine and
 * any pre-existing live file we displaced is restored. Without that,
 * a multi-file RNC/Pilot batch could end up half-promoted — a
 * partial chart set in chartPath defeats the quarantine guarantee.
 *
 * Pre-existing files in `targetDir` whose names collide with a
 * promoted filename are preserved by moving the original aside to a
 * sibling `<filename>.replaced-<ts>` first; on success those backups
 * are removed, on failure they're moved back into place. Without
 * this step, a failed multi-file promotion could leave the user's
 * previously working chart deleted with no replacement (the new file
 * was rolled back to quarantine, but the old file we overwrote en
 * route is gone).
 *
 * Each `filename` must be a plain basename (no `..`, no separators,
 * not absolute). The helper is the trust boundary between converter
 * output and the live chart directory; a converter that returns
 * `../foo.mbtiles` would otherwise write outside `targetDir`.
 */
export async function promoteQuarantine(
  quarantineDir: string,
  filenames: string[],
  targetDir: string
): Promise<void> {
  // Validate first: refuse to start any moves if any name is unsafe.
  for (const filename of filenames) {
    if (
      filename === '' ||
      path.basename(filename) !== filename ||
      filename.includes('..') ||
      path.isAbsolute(filename)
    ) {
      throw new Error(`Invalid promoted filename: ${JSON.stringify(filename)}`);
    }
  }

  await fs.promises.mkdir(targetDir, { recursive: true });

  // Phase 1: for any target filename that already exists, move the
  // current live file aside to a backup path in the same dir. Same-dir
  // keeps the rename atomic (no EXDEV), and on success we just rm the
  // backup; on failure we rename it back into place.
  const backupSuffix = `.replaced-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const backups: { live: string; backup: string }[] = [];
  for (const filename of filenames) {
    const livePath = path.join(targetDir, filename);
    let exists: boolean;
    try {
      await fs.promises.access(livePath, fs.constants.F_OK);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      const backupPath = `${livePath}${backupSuffix}`;
      await fs.promises.rename(livePath, backupPath);
      backups.push({ live: livePath, backup: backupPath });
    }
  }

  const moved: { from: string; to: string }[] = [];
  try {
    for (const filename of filenames) {
      const from = path.join(quarantineDir, filename);
      const to = path.join(targetDir, filename);
      try {
        await fs.promises.rename(from, to);
      } catch (err) {
        // EXDEV = cross-device link. Different filesystems → copy+unlink.
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EXDEV') {
          throw err;
        }
        await fs.promises.copyFile(from, to);
        await fs.promises.unlink(from);
      }
      moved.push({ from, to });
    }
  } catch (err) {
    // Roll back in two phases:
    //   1) Move each successfully promoted file back to the quarantine
    //      dir so the live chart library doesn't keep a partial set.
    //   2) Restore any pre-existing originals from `backups` so an
    //      attempted upgrade that failed doesn't take out the working
    //      chart the user had before.
    // Best-effort throughout — a rollback failure is logged but we
    // still throw the original error so the caller knows the promotion
    // didn't succeed.
    for (const { from, to } of moved) {
      try {
        await fs.promises.rename(to, from);
      } catch {
        try {
          await fs.promises.copyFile(to, from);
          await fs.promises.unlink(to);
        } catch (rollbackErr) {
          console.warn(
            `[charts-provider] promoteQuarantine rollback failed for ${to}: ${
              rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)
            }`
          );
        }
      }
    }
    for (const { live, backup } of backups) {
      try {
        await fs.promises.rename(backup, live);
      } catch (restoreErr) {
        console.warn(
          `[charts-provider] promoteQuarantine could not restore pre-existing ${live} from ${backup}: ${
            restoreErr instanceof Error ? restoreErr.message : String(restoreErr)
          }`
        );
      }
    }
    throw err;
  }

  // Promotion succeeded — drop the backups of replaced originals.
  // Best-effort: a leftover .replaced-* file is cosmetic, never
  // load-bearing for the live chart library.
  for (const { backup } of backups) {
    try {
      await fs.promises.unlink(backup);
    } catch (cleanupErr) {
      console.warn(
        `[charts-provider] promoteQuarantine could not delete backup ${backup}: ${
          cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
        }`
      );
    }
  }
}

/**
 * Best-effort cleanup of the quarantine subdir. Called whether the
 * conversion succeeded or failed — on success any non-promoted
 * leftovers (intermediate files, logs) get cleaned up; on failure
 * the half-built artifacts are dropped before they can pollute
 * anything.
 */
export function cleanupQuarantineDir(quarantineDir: string): void {
  // Unregister first, even if the rm below fails: the caller is done with
  // the dir either way, and leaving it out of the active set means the
  // next startup sweep can remove whatever the failed rm left behind.
  activeQuarantineDirs.delete(quarantineDir);
  try {
    fs.rmSync(quarantineDir, { recursive: true, force: true });
  } catch {
    // Quarantine may have already been swept by the startup
    // pass (concurrent conversion + restart edge case); not an
    // error worth surfacing.
  }
}

/**
 * Wipe stale subdirs under `<workDir>/in-progress/` at startup.
 * "Stale" means "not created in this process lifetime": `start()` runs on
 * every plugin config save while downloads/conversions from the previous
 * plugin lifecycle keep running, so any dir still in the active registry
 * belongs to live work and is skipped. After a real server restart the
 * registry is empty and everything on disk gets wiped, as before.
 *
 * Returns the count of dirs swept so callers can log it.
 */
export function sweepStaleQuarantineDirs(workDir: string): number {
  const root = path.join(workDir, QUARANTINE_ROOT_NAME);
  if (!fs.existsSync(root)) {
    return 0;
  }
  let swept = 0;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const dir = path.join(root, entry.name);
      if (activeQuarantineDirs.has(dir)) {
        continue;
      }
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        swept += 1;
      } catch {
        // Best-effort. Permissions / locked file shouldn't block
        // plugin start; the user can clean up by hand if needed.
      }
    }
  }
  return swept;
}

/**
 * Sanitize a chartNumber for use as a path segment. Catalog chart
 * numbers are typically integers or short alphanumerics; this is a
 * defensive guard against anything weird in user-uploaded ZIPs.
 */
function sanitizeIdSegment(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'unnamed';
}
