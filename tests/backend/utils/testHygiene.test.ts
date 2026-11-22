import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

/**
 * A test step a person would not take is a product finding, never a test fix.
 *
 * rooms.spec.ts clicked the results screen's "Play Again" in a retry loop until it worked: the
 * server refused the first click because it marked the room finished only after saving the
 * match, and the client dropped the refusal (test audit 2026-11-22). The spectator test blurred
 * the chat box because the box swallowed Escape; the docs tour clicked Create Room through
 * evaluate() because the open lobby chat covered it. So this reads EVERY Playwright file and
 * EVERY frontend unit test for the shapes those took. A use that stays is on an allowlist with
 * its count and reason; one that goes away must leave the list too.
 */

const ROOT = path.resolve(__dirname, '../../..');

function filesUnder(dir: string): string[] {
  return fs
    .readdirSync(path.join(ROOT, dir), { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !f.split(path.sep).includes('node_modules'))
    .map((f) => path.join(dir, f))
    .sort();
}

const E2E_FILES = filesUnder('e2e');
const UNIT_FILES = filesUnder('frontend/tests');

/** A person's action: a click, a key, typing, a pick, the mouse. */
const ACTION =
  /\.(?:click|dblclick|press|fill|type|check|uncheck|setChecked|selectOption|blur|focus|hover|tap|setInputFiles|pressSequentially|dispatchEvent)\(|\bkeyboard\.|\bmouse\.|\bclickCanvas\(|\bgameOver\.\w+\(/;
/** What a script in the page does that a person does not: click, focus, write state. */
const PAGE_WRITE =
  /\.click\(|\.focus\(|\.blur\(|dispatchEvent|(?:local|session)Storage\.setItem|\.(?:value|textContent|innerHTML)\s*=[^=]|setAttribute\(|removeAttribute\(|\.remove\(\)/;

const E2E_RULES: Record<string, RegExp> = {
  wait: /\bwaitForTimeout\(|\bsetTimeout\(\s*\w+\s*,\s*[1-9]/g,
  force: /\bforce:\s*true/g,
  dispatch: /\.dispatchEvent\(/g,
  'focus-blur': /\.(?:focus|blur)\(\)/g,
  // A click, and in the next statement the page is left: the leaving cancels what the click
  // started. Wait for what the person sees (the toast, the next screen) in between.
  'click-then-leave': /\.click\([^)]*\);?\s*\n\s*await [\w.()]+\.(?:reload|goto|close)\(/g,
};
const UNIT_RULES: Record<string, RegExp> = {
  wait: /\bsetTimeout\(\s*\w+\s*,\s*[1-9]/g,
  dispatch: /\.dispatchEvent\(/g,
  'focus-event': /new (?:Focus)?Event\(\s*['"](?:focus|blur|focusin|focusout)['"]/g,
  'focus-blur': /\.(?:focus|blur)\(\)/g,
};

/** The bracketed text that starts at `open` (a "(", "{" or "["), brackets included. */
function bracketed(src: string, open: number): string {
  const close = { '(': ')', '{': '}', '[': ']' }[src[open] as '(' | '{' | '['];
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === src[open]) depth++;
    else if (src[i] === close && --depth === 0) return src.slice(open, i + 1);
  }
  return src.slice(open);
}

/** How many bracketed blocks opened by `start` (its match ends on the bracket) hold `inner`. */
function blocksWith(src: string, start: RegExp, inner: RegExp, after?: RegExp): number {
  let n = 0;
  for (const m of src.matchAll(start)) {
    const open = m.index! + m[0].length - 1;
    const block = bracketed(src, open);
    if (after && !after.test(src.slice(open + block.length))) continue;
    if (inner.test(block)) n++;
  }
  return n;
}

const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

function count(src: string, rules: Record<string, RegExp>): Record<string, number> {
  const found: Record<string, number> = {};
  for (const [name, rule] of Object.entries(rules)) found[name] = src.match(rule)?.length ?? 0;
  return found;
}

function e2eFindings(raw: string): Record<string, number> {
  const src = stripComments(raw);
  const found = count(src, E2E_RULES);
  // An action repeated until something shows: inside toPass, expect.poll or a counting loop.
  found['retry-action'] =
    blocksWith(src, /expect\(\s*async\s*\(\)\s*=>\s*\{/g, ACTION, /^\s*\)\s*\.toPass\(/) +
    blocksWith(src, /expect\s*\.poll\(/g, ACTION) +
    blocksWith(src, /\b(?:for\s*\(\s*let\s[^;]*;[^;]*;[^)]*\)|while\s*\([^)]*\))\s*\{/g, ACTION);
  found['page-script-writes'] = blocksWith(
    src,
    /\.(?:evaluate|evaluateAll|evaluateHandle|\$eval|\$\$eval|addInitScript)\(/g,
    PAGE_WRITE,
  );
  return Object.fromEntries(Object.entries(found).filter(([, n]) => n > 0));
}

function unitFindings(raw: string): Record<string, number> {
  const found = count(stripComments(raw), UNIT_RULES);
  return Object.fromEntries(Object.entries(found).filter(([, n]) => n > 0));
}

/** "file rule" -> [count, why it is not a workaround]. */
const TOUR = 'docs tour: stages a byte-reproducible screenshot, it tests no behaviour';
const JSDOM = 'jsdom has no input devices: the event is how a unit test clicks or types';
const E2E_ALLOWED: Record<string, [number, string]> = {
  'e2e/b/editor.spec.ts dispatch': [
    1,
    'shortcut(): Ctrl+Z down/up in one frame pins the key-queue regression; a real keyboard cannot',
  ],
  'e2e/b/editor.spec.ts page-script-writes': [1, 'the same shortcut() dispatch'],
  'e2e/b/support.ts page-script-writes': [
    1,
    'graphics quality Low for the software-rendered arena on a loaded host, before the page loads',
  ],
  'e2e/b/themes.spec.ts page-script-writes': [
    1,
    'rgb(): lets the browser normalise a colour on a temporary element, read only',
  ],
  'e2e/player/settings.spec.ts page-script-writes': [
    1,
    'marks the first "Saved!" so the second one can be told apart; changes nothing the app reads',
  ],
  'e2e/player/lib.ts retry-action': [
    1,
    'selfDestruct(): Space again while spawn protection or the countdown voids the bomb, as a player does',
  ],
  'e2e/player/lib.ts wait': [1, 'admin(): polls /api/health before the first test, no page'],
  'e2e/docs/seed.ts wait': [2, 'docs seed: health poll and a rate-limit back-off, no page'],
  'e2e/docs/tour.spec.ts page-script-writes': [6, TOUR],
  'e2e/docs/tour.spec.ts wait': [10, TOUR],
};
const UNIT_ALLOWED: Record<string, [number, string]> = {
  'frontend/tests/game/gameClientFixes.test.ts dispatch': [3, JSDOM],
  'frontend/tests/game/gameClientFixes.test.ts focus-event': [
    1,
    'the window blur handler is the subject: keys held while the window loses focus',
  ],
  'frontend/tests/ui/adminTabFixes.test.ts dispatch': [5, JSDOM],
  'frontend/tests/ui/adminTabs.test.ts dispatch': [3, JSDOM],
  'frontend/tests/ui/authResetMode.test.ts dispatch': [1, JSDOM],
  'frontend/tests/ui/lobbyPanels.test.ts dispatch': [1, JSDOM],
  'frontend/tests/utils/reconcileChildren.test.ts dispatch': [1, JSDOM],
  'frontend/tests/utils/trapFocus.test.ts dispatch': [6, JSDOM],
  'frontend/tests/utils/trapFocus.test.ts focus-blur': [
    8,
    'trapFocus is the subject: where the focus goes is what it tests',
  ],
};

function scan(
  files: string[],
  findings: (src: string) => Record<string, number>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const file of files) {
    for (const [rule, n] of Object.entries(
      findings(fs.readFileSync(path.join(ROOT, file), 'utf8')),
    ))
      out[`${file} ${rule}`] = n;
  }
  return out;
}

const counts = (allowed: Record<string, [number, string]>) =>
  Object.fromEntries(Object.entries(allowed).map(([k, [n]]) => [k, n]));

describe('test hygiene: no step a person would not take', () => {
  it('in the Playwright files', () => {
    expect(E2E_FILES.length).toBeGreaterThanOrEqual(30);
    expect(scan(E2E_FILES, e2eFindings)).toEqual(counts(E2E_ALLOWED));
  });

  it('in the frontend unit tests', () => {
    expect(UNIT_FILES.length).toBeGreaterThanOrEqual(50);
    expect(scan(UNIT_FILES, unitFindings)).toEqual(counts(UNIT_ALLOWED));
  });

  it('every allowed use has a reason', () => {
    for (const [key, [n, why]] of Object.entries({ ...E2E_ALLOWED, ...UNIT_ALLOWED })) {
      expect(n > 0 && why.length > 20, key).toBe(true);
    }
  });

  it('catches the shapes it is for', () => {
    // The loop that hid the refused Play Again, verbatim (rooms.spec.ts before 2026-11-22).
    const playAgain = `
  await expect(async () => {
    await gameOver.action(page);
    await expect(page.getByRole('heading', { name })).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 30_000 });
`;
    expect(e2eFindings(playAgain)).toEqual({ 'retry-action': 1 });
    // Escape until the menu shows, the blurred chat box, the tour's script click.
    const escape = `
    await expect(async () => {
      if (!(await leave.isVisible())) await page.keyboard.press('Escape');
      await expect(leave).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
`;
    expect(e2eFindings(escape)).toEqual({ 'retry-action': 1 });
    expect(e2eFindings("  await page.locator('#spec-chat-input').blur();\n")).toEqual({
      'focus-blur': 1,
    });
    const press = `  await page.locator(selector).evaluate((el: HTMLElement) => el.click());\n`;
    expect(e2eFindings(press)).toEqual({ 'page-script-writes': 1 });
    expect(
      e2eFindings("  await page.evaluate(() => localStorage.setItem('blast-arena-theme', id));"),
    ).toEqual({ 'page-script-writes': 1 });
    expect(e2eFindings('  await page.waitForTimeout(2500);\n')).toEqual({ wait: 1 });
    expect(e2eFindings('await new Promise((r) => setTimeout(r, 1100));')).toEqual({ wait: 1 });
    expect(e2eFindings('await row.click({ force: true });')).toEqual({ force: 1 });
    expect(e2eFindings("el.dispatchEvent(new KeyboardEvent('keydown'))")).toEqual({ dispatch: 1 });
    const leftAtOnce = `  await pageB.getByRole('button', { name: 'Continue' }).click();
  await pageB.context().close();
`;
    expect(e2eFindings(leftAtOnce)).toEqual({ 'click-then-leave': 1 });
    const loop = `  for (let i = 0; i < 5; i++) {
    await page.keyboard.press('Escape');
    if (await menu.isVisible()) break;
  }`;
    expect(e2eFindings(loop)).toEqual({ 'retry-action': 1 });
    expect(unitFindings("window.dispatchEvent(new Event('blur'));")).toEqual({
      dispatch: 1,
      'focus-event': 1,
    });
    expect(unitFindings('input.focus();')).toEqual({ 'focus-blur': 1 });

    // Reading in a loop, waiting for what the person sees, a read-only probe: all fine.
    const polling = `
  await expect(async () => {
    expect(await page.locator('.row').count()).toBe(3);
  }).toPass({ timeout: 30_000 });
  await expect.poll(() => scenes(page)).toContain('GameOverScene');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(toast(page, 'Saved')).toBeVisible();
  await page.reload();
  for (const p of [page, pageB]) await p.locator('.x').click();
  const ids = await nav.evaluateAll((els) => els.map((e) => e.id));
`;
    expect(e2eFindings(polling)).toEqual({});
    expect(unitFindings('const flush = () => new Promise((r) => setTimeout(r, 0));')).toEqual({});
  });
});
