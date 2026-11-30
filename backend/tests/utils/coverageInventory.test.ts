import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

/**
 * The e2e coverage maps list one row per item of their inventory command. Nothing ran those
 * commands: e2e/b/inventory.sh had exited 1 for weeks (the languages moved to a shared constant)
 * and COVERAGE.b.md claimed 218 items while the code had 220 (test audit 2026-11-22). Both sides
 * are read here, so a new admin call, view, tab or event needs its row.
 */

const ROOT = path.resolve(__dirname, '../../..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const run = (args: string[]) =>
  execFileSync('bash', args, { cwd: ROOT, encoding: 'utf8' }).trim().split('\n').sort();

describe('e2e coverage maps', () => {
  it('COVERAGE.b.md has a row for each item inventory.sh lists, and their count', () => {
    const items = run(['e2e/b/inventory.sh'])
      .map((l) => l.replace(/^(tab|admin|account|language|theme|editor) /, ''))
      .sort();
    const md = read('e2e/COVERAGE.b.md');
    const rows = [...md.matchAll(/^\| `([^`]+)` \| (?:✅|❌) \|/gm)].map((m) => m[1]);
    expect(items.length).toBeGreaterThan(200);
    expect(rows.sort()).toEqual(items);
    const done = [...md.matchAll(/^\| `[^`]+` \| ✅ \|/gm)].length;
    expect(md).toContain(`**Items:** ${items.length} `);
    expect(md).toContain(`**Status:** ✅ ${done} · ❌ ${items.length - done}`);
  });

  it('COVERAGE.a.md has a row for each item its inventory command lists, and their count', () => {
    const md = read('e2e/COVERAGE.a.md');
    const items = run(['-c', md.match(/```bash\n([\s\S]*?)```/)![1]]);
    const rows = [...md.matchAll(/^\| ((?:scene|view|tab|event) [^|]+?) \|/gm)].map((m) => m[1]);
    expect(items.length).toBeGreaterThan(70);
    expect(rows.sort()).toEqual(items);
    expect(md).toContain(`**${items.length} items**`);
  });
});
