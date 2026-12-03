import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { withFileLock } from './file-lock.js';

// The transient lock failures this suite verifies are Windows-only OS
// conditions (a name that is still being deleted answers the exclusive
// create with EPERM/EACCES, and a scanner can hold it with EBUSY) that
// cannot be produced deterministically from Node, so the fs calls are
// wrapped in spies that delegate to the real ones.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: vi.fn(actual.open),
    stat: vi.fn(actual.stat),
    rename: vi.fn(actual.rename),
  };
});

/** Builds a Node.js system error carrying the given errno code. */
function nodeError(code: string, syscall = 'open'): NodeJS.ErrnoException {
  const err = new Error(`${code}: operation not permitted, ${syscall}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe('withFileLock transient failures', () => {
  let tmpDir: string;
  let lockPath: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-file-lock-transient-'));
    lockPath = path.join(tmpDir, 'test.lock');
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(fs.open).mockImplementation(actual.open);
    vi.mocked(fs.stat).mockImplementation(actual.stat);
    vi.mocked(fs.rename).mockImplementation(actual.rename);
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  /** Creates a lock file old enough for the next waiter to reclaim it. */
  async function writeStaleLock(): Promise<void> {
    await fs.writeFile(lockPath, '99999 0 abandoned\n');
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lockPath, old, old);
  }

  it('retries a create the OS refuses with EPERM', async () => {
    const openMock = vi.mocked(fs.open);
    openMock.mockRejectedValueOnce(nodeError('EPERM')).mockRejectedValueOnce(nodeError('EACCES'));

    await expect(
      withFileLock(lockPath, async () => 'ok', { timeoutMs: 2_000, retryDelayMs: 5 }),
    ).resolves.toBe('ok');

    expect(openMock.mock.calls.length).toBe(3);
    await expect(fs.access(lockPath)).rejects.toThrow();
  });

  it('still fails fast on a non-transient error', async () => {
    const openMock = vi.mocked(fs.open);
    openMock.mockRejectedValueOnce(nodeError('ENOENT'));

    await expect(
      withFileLock(lockPath, async () => 'never', { timeoutMs: 2_000, retryDelayMs: 5 }),
    ).rejects.toThrow(/ENOENT/);

    expect(openMock.mock.calls.length).toBe(1);
  });

  it('treats a lock it cannot stat as live and takes it on the next attempt', async () => {
    await writeStaleLock();
    vi.mocked(fs.stat).mockRejectedValueOnce(nodeError('EPERM', 'stat'));

    await expect(
      withFileLock(lockPath, async () => 'ok', { timeoutMs: 5_000, staleMs: 100, retryDelayMs: 5 }),
    ).resolves.toBe('ok');
  });

  it('retries a reclaim rename the OS refuses with EPERM', async () => {
    await writeStaleLock();
    const renameMock = vi.mocked(fs.rename);
    renameMock.mockRejectedValueOnce(nodeError('EPERM', 'rename'));

    await expect(
      withFileLock(lockPath, async () => 'ok', { timeoutMs: 5_000, staleMs: 100, retryDelayMs: 5 }),
    ).resolves.toBe('ok');

    expect(renameMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('names the reclaim refusal in the timeout error', async () => {
    // A stale lock that cannot be renamed away (a scanner holds it) must
    // not end as an anonymous timeout: the real errno explains it.
    await writeStaleLock();
    vi.mocked(fs.rename).mockRejectedValue(nodeError('EBUSY', 'rename'));

    await expect(
      withFileLock(lockPath, async () => 'never', {
        timeoutMs: 300,
        staleMs: 100,
        retryDelayMs: 5,
      }),
    ).rejects.toThrow(/EBUSY/);
  });

  it('fails with the real error when an ambiguous refusal outlives the settle window', async () => {
    // A directory that cannot be written refuses every create with
    // EACCES; the waiter must surface that error quickly instead of
    // waiting out the whole lock timeout once per credential entry.
    vi.mocked(fs.open).mockRejectedValue(nodeError('EACCES'));

    const started = Date.now();
    await expect(
      withFileLock(lockPath, async () => 'never', { timeoutMs: 10_000, retryDelayMs: 5 }),
    ).rejects.toThrow(/EACCES/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
