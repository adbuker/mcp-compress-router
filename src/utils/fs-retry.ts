/**
 * Error codes the OS returns for a file that is momentarily unavailable
 * rather than permanently inaccessible: a name that is still being
 * deleted, a file another process holds open, or a scanner in the way.
 *
 * On Windows this is how a momentarily locked file looks - `EPERM` or
 * `EACCES` instead of a wait, plus `EBUSY` for a scanner - while POSIX
 * mostly reports the delete race the same way.
 */
export const TRANSIENT_FS_ERROR_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * Type guard for Node.js system errors that carry a `code` property.
 *
 * @param err - The caught value.
 * @returns True when the value is an Error with a string `code`.
 */
export function isNodeError(err: unknown): err is NodeJS.ErrnoException & { code: string } {
  return err instanceof Error && typeof (err as NodeJS.ErrnoException).code === 'string';
}

/**
 * Waits for the given number of milliseconds.
 *
 * @param ms - Delay in milliseconds.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
