// Regression guard for the returning-caller greeting in public/index-new.html.
// The stored recommended_next is an internal action note and must NEVER be read
// aloud in the firstMessage opener: it reads awkwardly and gets cut off
// mid-sentence (Dec 22 daily review 01a29b31 "...contact both prope"). Cases A
// and B must REFERENCE the next step, not recite it. The full recommendation
// still reaches Lani via the RETURNING MEMBER PROFILE / liveContext, so this is
// a wording-only change; the 868 case logic (A/B/C/D/vendor) is untouched.
// Run: node tests/returning-greeting-no-recite.test.mjs   (no network)
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', 'public', 'index-new.html'), 'utf8');

let failed = 0;
function check(label, fn) {
  try { fn(); console.log('ok   ' + label); }
  catch (e) { failed++; console.log('FAIL ' + label + ' - ' + e.message); }
}

// 1. The recitation must be gone: no recommendation text interpolated into a greeting.
check('greeting does not interpolate recA', () =>
  assert.ok(!/\+\s*recA\s*\+/.test(html), 'found "+ recA +" still in the file'));
check('greeting does not interpolate recB', () =>
  assert.ok(!/\+\s*recB\s*\+/.test(html), 'found "+ recB +" still in the file'));

// 2. The now-dead consts must be removed.
check('recA const removed', () =>
  assert.ok(!/const\s+recA\b/.test(html), 'const recA still declared'));
check('recB const removed', () =>
  assert.ok(!/const\s+recB\b/.test(html), 'const recB still declared'));

// 3. The old recitation phrases must be gone.
check('old phrase "The next step we landed on was:" gone', () =>
  assert.ok(!html.includes('The next step we landed on was:'), 'phrase still present'));
check('old phrase "the next step was: " gone', () =>
  assert.ok(!html.includes('the next step was: '), 'phrase still present'));

// 4. The new reference-only phrasing must be present (cases A and B still follow up).
check('case A references the next step without reciting', () =>
  assert.ok(html.includes('follow up on the next step we landed on last time'), 'case A phrasing missing'));
check('case B references an earlier next step without reciting', () =>
  assert.ok(html.includes('We also have a next step from an earlier call to pick up on'), 'case B phrasing missing'));

// 5. Greeting strings are single-quoted JS: no apostrophes may have slipped into the new lines.
for (const line of html.split('\n')) {
  if (line.includes('follow up on the next step') || line.includes('a next step from an earlier call')) {
    check('no apostrophe in new greeting line: ' + line.trim().slice(0, 48) + '...', () =>
      assert.ok(!/[A-Za-z]'[A-Za-z]/.test(line), 'apostrophe found in a single-quoted greeting string'));
  }
}

console.log(failed ? ('\n' + failed + ' FAILED') : '\nall passed');
process.exit(failed ? 1 : 0);
