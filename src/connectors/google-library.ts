import { createRequire } from 'node:module';
import type { google as GoogleLibrary } from 'googleapis';

const require = createRequire(import.meta.url);
/**
 * googleapis loads about a thousand modules, which can delay MCP startup past a client's first tool lookup.
 * Accounts that never call Google must not pay for it. Node caches the module after the first call.
 */
export function googleLibrary(): typeof GoogleLibrary {
  return (require('googleapis') as { google: typeof GoogleLibrary }).google;
}
