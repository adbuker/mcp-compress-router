import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { withFileLock } from './file-lock.js';

// The transient lock-create failure this suite verifies is a Windows-only
// OS condition (a name that is still being deleted answers the exclusive
// create with EPERM/EACCES) and cannot be produced deterministically from
// Node, so the open call is wrapped in a spy that delegates to the real one.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: vi.fn(actual.open),
  };
});

/** Builds a Node.js system error carrying the given errno code. */
function nodeError(code: string): NodeJS.ErrnoException {
  const err = new Error(`${code}: operation not permitted, open`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe('withFileLock transient create failures', () => {
  let tmpDir: string;
  let lockPath: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-file-lock-transient-'));
    lockPath = path.join(tmpDir, 'test.lock');
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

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
});
