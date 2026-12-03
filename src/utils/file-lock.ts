import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { isNodeError, sleep, TRANSIENT_FS_ERROR_CODES } from './fs-retry.js';

/**
 * Options controlling how {@link withFileLock} waits for and reclaims a
 * lock file.
 */
export interface FileLockOptions {
  /**
   * Maximum time (ms) to wait for the lock before failing. Defaults to
   * 15000.
   */
  timeoutMs?: number;
  /**
   * Age (ms) after which a lock file whose mtime has not been renewed is
   * considered abandoned and may be reclaimed. The holder renews the
   * mtime while its task runs, so a live holder is never reclaimed.
   * Defaults to 10000.
   */
  staleMs?: number;
  /**
   * Base delay (ms) between acquisition attempts; a random jitter of up
   * to the same duration is added so competing processes do not retry in
   * lockstep. Defaults to 25.
   */
  retryDelayMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_STALE_MS = 10_000;
const DEFAULT_RETRY_DELAY_MS = 25;

/**
 * How long (ms) a create refused with an ambiguous code is retried.
 *
 * `EPERM`, `EACCES`, and `EBUSY` may mean "the name is still being
 * deleted" (clears within microseconds) or "this directory cannot be
 * written at all". Retrying them for the full lock timeout would turn a
 * permanent permission problem into a long stall, once per stored
 * credential entry, so they get a short window and then fail with their
 * own error, which names the real reason.
 */
const AMBIGUOUS_ERROR_RETRY_MS = 1_000;

/**
 * Error codes from creating the exclusive lock file that mean "another
 * holder owns the lock, or is releasing it right now" rather than
 * "locking is impossible".
 *
 * POSIX reports the first case as EEXIST. Windows reports the name of a
 * file that is still being deleted (the previous holder released the
 * lock between the failed create and this attempt) as EPERM or EACCES,
 * and a concurrent file scanner can produce EBUSY; retrying all of them
 * keeps a transient condition from becoming a fatal startup error.
 */
const CONTENTION_ERROR_CODES = new Set([...TRANSIENT_FS_ERROR_CODES, 'EEXIST']);

/**
 * Runs `task` while holding an exclusive lock at `lockPath`.
 *
 * The lock is a file created with the exclusive `wx` flag, so it works
 * across processes on the same host: every process that shares the path
 * contends on the same inode and the OS grants it to exactly one holder.
 * The file is removed when the task settles, even when it throws.
 *
 * A holder renews the lock file's mtime while its task runs; a lock whose
 * mtime stops advancing for `staleMs` is treated as abandoned (the holder
 * crashed or was killed) and is reclaimed by a waiter. Waiters give up
 * with a descriptive error after `timeoutMs`.
 *
 * Locking is advisory: it only coordinates code that goes through this
 * helper, and the critical section should stay short because other
 * processes wait for it.
 *
 * @param lockPath - Absolute path of the lock file (created on demand).
 * @param task - The operation to run while holding the lock.
 * @param options - Wait, staleness, and retry tuning.
 * @returns The task's result.
 * @throws When the lock cannot be acquired before `timeoutMs`, or the
 *   task throws (the lock is released first).
 */
export async function withFileLock<T>(
  lockPath: string,
  task: () => Promise<T>,
  options?: FileLockOptions,
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = options?.staleMs ?? DEFAULT_STALE_MS;
  const retryDelayMs = options?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  const token = await acquireLock(lockPath, timeoutMs, staleMs, retryDelayMs);
  const heartbeat = setInterval(
    () => {
      void fs.utimes(lockPath, new Date(), new Date()).catch(() => {});
    },
    Math.max(1, Math.floor(staleMs / 2)),
  );
  heartbeat.unref?.();

  try {
    return await task();
  } finally {
    clearInterval(heartbeat);
    await releaseLock(lockPath, token);
  }
}

/**
 * Records a create refusal that may be transient and throws it once it
 * outlives {@link AMBIGUOUS_ERROR_RETRY_MS}.
 *
 * `EEXIST` means a live holder, so it resets the window. `EPERM`,
 * `EACCES`, and `EBUSY` mean either a name that is still being deleted
 * or a directory that cannot be written; a run of them longer than the
 * settle window is the latter.
 *
 * @param code - The errno code of the refusal.
 * @param since - Start of the current ambiguous run, 0 when none.
 * @param err - The original error, rethrown when the window is spent.
 * @returns The updated start of the ambiguous run.
 * @throws The original error when the ambiguous run is too long.
 */
function trackAmbiguousRefusal(
  code: string,
  since: number,
  err: NodeJS.ErrnoException & { code: string },
): number {
  if (code === 'EEXIST') {
    return 0;
  }
  if (since === 0) {
    return Date.now();
  }
  if (Date.now() - since >= AMBIGUOUS_ERROR_RETRY_MS) {
    throw err;
  }
  return since;
}

/**
 * Creates the lock file and writes this holder's token into it.
 *
 * @param lockPath - Absolute path of the lock file.
 * @param token - This holder's unique token.
 * @throws The OS error when the file already exists or is unavailable.
 */
async function createLockFile(lockPath: string, token: string): Promise<void> {
  const handle = await fs.open(lockPath, 'wx', 0o600);
  try {
    await handle.writeFile(`${process.pid} ${Date.now()} ${token}\n`);
  } finally {
    await handle.close();
  }
}

/**
 * Reclaims a stale lock file by renaming it away, then deleting the
 * renamed copy.
 *
 * @param lockPath - Absolute path of the lock file.
 * @param token - This holder's unique token, used in the reclaim path.
 * @returns The transient error that stopped the reclaim, or undefined
 *   when the stale lock was removed or another waiter had already won.
 * @throws A non-transient rename error.
 */
async function reclaimStaleLock(
  lockPath: string,
  token: string,
): Promise<(NodeJS.ErrnoException & { code: string }) | undefined> {
  const reclaimPath = `${lockPath}.reclaim-${token}`;
  try {
    await fs.rename(lockPath, reclaimPath);
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') {
      // Another waiter reclaimed the stale lock first.
      return undefined;
    }
    if (isNodeError(err) && CONTENTION_ERROR_CODES.has(err.code)) {
      return err;
    }
    throw err;
  }
  await fs.unlink(reclaimPath).catch(() => {});
  return undefined;
}

/**
 * Builds the error thrown when the lock cannot be taken in time. The
 * last real refusal is named when it is not a plain contention, so a
 * permission problem is not reported as an anonymous timeout.
 *
 * @param timeoutMs - The budget that was spent.
 * @param lockPath - Absolute path of the lock file.
 * @param refusal - The last refusal seen, if any.
 * @returns The error to throw.
 */
function lockTimeoutError(
  timeoutMs: number,
  lockPath: string,
  refusal: (NodeJS.ErrnoException & { code: string }) | undefined,
): Error {
  const reason = refusal && refusal.code !== 'EEXIST' ? ` (last error: ${refusal.code})` : '';
  return new Error(`Timed out after ${timeoutMs}ms waiting for lock: ${lockPath}${reason}`);
}

/**
 * Creates the lock file, retrying with jittered delays until the timeout
 * elapses. A create that the OS refuses because the lock is taken or
 * mid-deletion (EEXIST, or EPERM/EACCES/EBUSY on Windows) is retried the
 * same way. An existing lock whose mtime is older than `staleMs` is
 * reclaimed and retried: the stale file is atomically renamed to a
 * unique per-attempt path before removal, so when several waiters
 * observe the same abandoned lock exactly one rename succeeds and the
 * losers retry without touching a freshly created lock. Every failed
 * attempt waits before the next one, so no branch can spin.
 *
 * @param lockPath - Absolute path of the lock file.
 * @param timeoutMs - Overall acquisition deadline.
 * @param staleMs - Age after which an existing lock is abandoned.
 * @param retryDelayMs - Base retry delay, jittered.
 * @returns A unique token identifying this holder, for safe release.
 * @throws When the lock is held by a live process past the deadline.
 */
async function acquireLock(
  lockPath: string,
  timeoutMs: number,
  staleMs: number,
  retryDelayMs: number,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  // Start of the current run of ambiguous refusals (see
  // AMBIGUOUS_ERROR_RETRY_MS). A real EEXIST contention resets it: the
  // holder was there, so a following EPERM is most likely its delete.
  let ambiguousSince = 0;
  let lastRefusal: (NodeJS.ErrnoException & { code: string }) | undefined;
  let reclaimRefusal: (NodeJS.ErrnoException & { code: string }) | undefined;

  for (;;) {
    const token = randomUUID();
    try {
      await createLockFile(lockPath, token);
      return token;
    } catch (err) {
      if (!isNodeError(err) || !CONTENTION_ERROR_CODES.has(err.code)) {
        throw err;
      }
      lastRefusal = err;
      ambiguousSince = trackAmbiguousRefusal(err.code, ambiguousSince, err);
    }

    if (Date.now() >= deadline) {
      throw lockTimeoutError(timeoutMs, lockPath, reclaimRefusal ?? lastRefusal);
    }

    reclaimRefusal = undefined;
    if (await isStale(lockPath, staleMs)) {
      reclaimRefusal = await reclaimStaleLock(lockPath, token);
    }

    // Every failed attempt waits, so no branch can spin on a refusal.
    await sleep(retryDelayMs + Math.floor(Math.random() * retryDelayMs));
  }
}

/**
 * Whether an existing lock file is abandoned: its mtime has not been
 * renewed for longer than `staleMs`. A lock that disappeared between the
 * failed create and this check is also considered reclaimable.
 *
 * @param lockPath - Absolute path of the lock file.
 * @param staleMs - Age after which the lock is abandoned.
 * @returns True when the lock may be removed and retried.
 */
async function isStale(lockPath: string, staleMs: number): Promise<boolean> {
  try {
    const stat = await fs.stat(lockPath);
    return Date.now() - stat.mtimeMs > staleMs;
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') {
      return true;
    }
    if (isNodeError(err) && CONTENTION_ERROR_CODES.has(err.code)) {
      // The lock is mid-deletion and cannot be inspected. Treat it as
      // live: the caller sleeps and retries instead of failing.
      return false;
    }
    throw err;
  }
}

/**
 * Releases the lock, but only when the file still carries this holder's
 * token: if the lock went stale and another process reclaimed it, that
 * process's lock must not be deleted.
 *
 * A holder frozen mid-critical-section for longer than `staleMs` is
 * inherently reclaimable, because its heartbeat is frozen too: waiters
 * then legitimately treat the lock as abandoned and reclaim it while
 * the frozen holder still considers itself the owner. That is accepted
 * for this advisory scheme — the critical sections are short, and a
 * frozen process cannot be trusted to release anyway.
 *
 * @param lockPath - Absolute path of the lock file.
 * @param token - The token returned by {@link acquireLock}.
 */
async function releaseLock(lockPath: string, token: string): Promise<void> {
  try {
    const raw = await fs.readFile(lockPath, 'utf-8');
    if (!raw.includes(token)) {
      return;
    }
    await fs.unlink(lockPath);
  } catch {
    // The lock file is already gone; nothing to release.
  }
}
