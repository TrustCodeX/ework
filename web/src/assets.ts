import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const TYPES: Record<string, string> = {
  'style.css': 'text/css; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'icon.svg': 'image/svg+xml',
  'manifest.webmanifest': 'application/manifest+json',
};

/** Static files, read once at start. */
export const STATIC = new Map(
  Object.entries(TYPES).map(([name, type]) => [
    name,
    { type, body: readFileSync(new URL(`./static/${name}`, import.meta.url)) },
  ]),
);

/** Changes whenever any static file changes, so browsers never keep a stale copy. */
export const ASSET_VERSION = createHash('sha256')
  .update(Buffer.concat([...STATIC.values()].map((file) => file.body)))
  .digest('hex')
  .slice(0, 10);
