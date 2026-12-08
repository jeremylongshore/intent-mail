/**
 * Shared Configuration
 *
 * Single source of truth for server metadata to avoid duplication.
 */

import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const SERVER_NAME = 'intentmail-mcp-server';
export const SERVER_VERSION = '0.5.1';

/**
 * Database configuration
 */
export function defaultDataDirectory(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const base = env.XDG_DATA_HOME || join(home, '.local', 'share');
  if (!isAbsolute(base)) throw new Error('XDG_DATA_HOME must be an absolute path');
  return join(base, 'intentmail');
}

export const DB_PATH = resolve(process.env.INTENTMAIL_DB_PATH || join(defaultDataDirectory(), 'intentmail.db'));
/** All managed mail artifacts follow the configured database into its private directory. */
export const DATA_DIR = dirname(DB_PATH);
export const BLOBS_DIR = join(DATA_DIR, 'blobs');
export const INDEXES_DIR = join(DATA_DIR, 'indexes');
export const EXPORTS_DIR = join(DATA_DIR, 'exports');
