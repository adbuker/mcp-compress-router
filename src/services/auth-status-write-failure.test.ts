import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { persistAuthRequirements } from './auth-status.js';
import { createHttpFixtureServer } from '../../test/fixture-http-server.js';
import { Logger, resolveServerTimeouts } from '../utils/index.js';
import type { DownstreamServerConfig } from '../utils/index.js';

// The credentials store is written through an atomic rename; this suite
// makes that rename fail to prove the auth-requirement cache never
// aborts startup on a write error.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: vi.fn(actual.rename),
  };
});

/** Builds a Node.js system error carrying the given errno code. */
function nodeError(code: string): NodeJS.ErrnoException {
  const err = new Error(`${code}: operation not permitted, rename`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe('persistAuthRequirements write failure', () => {
  let fixture: Awaited<ReturnType<typeof createHttpFixtureServer>>;
  let fixtureUrl: string;
  let tmpDir: string;
  let configPath: string;

  beforeAll(async () => {
    fixture = await createHttpFixtureServer();
    const address = fixture.server.address() as AddressInfo;
    fixtureUrl = `http://localhost:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      fixture.server.close(() => resolve());
    });
  });

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-auth-write-failure-'));
    configPath = path.join(tmpDir, 'mcp.json');
    await fs.writeFile(configPath, JSON.stringify({ mcpServers: {} }));
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(fs.rename).mockImplementation(actual.rename);
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true });
  });

  it('logs the failure and keeps going when the store cannot be written', async () => {
    vi.mocked(fs.rename).mockRejectedValue(nodeError('ENOENT'));
    const server: DownstreamServerConfig = {
      name: 'plain-fixture',
      description: 'Plain HTTP fixture server',
      type: 'http',
      url: fixtureUrl,
      timeout: resolveServerTimeouts(),
    };

    const messages: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
      messages.push(typeof chunk === 'string' ? chunk : String(chunk));
      return true;
    }) as typeof process.stderr.write);

    try {
      await expect(
        persistAuthRequirements(configPath, [server], new Logger('warn')),
      ).resolves.toBeUndefined();
    } finally {
      stderrSpy.mockRestore();
    }

    expect(messages.some((m) => m.includes('Failed to cache auth requirement'))).toBe(true);
    // The failed cache write leaves no store and no temporary sibling.
    const entries = await fs.readdir(tmpDir);
    expect(entries.filter((name) => name !== 'mcp.json')).toEqual([]);
  });
});
