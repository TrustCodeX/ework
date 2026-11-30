// Repository rules a reviewer would otherwise have to remember.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { DICTIONARIES } from '../src/i18n.ts';

const ROOT = new URL('..', import.meta.url).pathname;
const SKIP = new Set(['node_modules', '.git', 'data', 'package-lock.json']);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (SKIP.has(name)) return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

const all = files(ROOT).filter((p) => /\.(ts|js|css|md|json|yml|yaml|svg|webmanifest|txt)$|Dockerfile$/.test(p));

describe('repository hygiene', () => {
  it('never names the company this exercise was modeled on', () => {
    // Kept out of every file, this one included, so the name is assembled.
    const word = new RegExp(['re', 'send'].join(''), 'i');
    const hits = all.filter((p) => word.test(readFileSync(p, 'utf8'))).map((p) => relative(ROOT, p));
    assert.deepEqual(hits, []);
  });

  it('has no em or en dashes anywhere', () => {
    const dash = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);
    const hits = all.filter((p) => dash.test(readFileSync(p, 'utf8'))).map((p) => relative(ROOT, p));
    assert.deepEqual(hits, []);
  });

  it('translates every key it uses, in both languages', () => {
    const en = Object.keys(DICTIONARIES.en).sort();
    const pt = Object.keys(DICTIONARIES.pt).sort();
    assert.deepEqual(pt, en, 'en and pt have the same keys');
    const used = new Set<string>();
    for (const path of all.filter((p) => p.includes('/src/') && p.endsWith('.ts'))) {
      for (const match of readFileSync(path, 'utf8').matchAll(/\bt\('([a-z][\w]*\.[\w.]+)'/g)) used.add(match[1]);
    }
    const missing = [...used].filter((key) => !(key in DICTIONARIES.en));
    assert.deepEqual(missing, []);
  });
});
