/**
 * @fileoverview The Focus database location and filesystem outcomes shared by
 * the permission probe and the Focus readers.
 * @module services/focus/focus-database
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

/** Resolve the current user's database at call time, as the Focus tools do. */
export function focusDatabaseDirectory(): string {
  // Bun can cache homedir() even after the host changes HOME.
  return join(process.env.HOME || homedir(), 'Library', 'DoNotDisturb', 'DB');
}

/** Keep filesystem paths private and propagate cancellation to the request boundary. */
export function focusErrorCode(err: unknown): string | undefined {
  if (err instanceof Error && err.name === 'AbortError') throw err;
  return err instanceof Error && 'code' in err && typeof err.code === 'string'
    ? err.code
    : undefined;
}
