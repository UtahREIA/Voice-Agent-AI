// Regression test for the 539 write-side name guard in api/ghl-sync.js.
// Run: node tests/ghl-sync-trusted-name.test.mjs   (no network)
// Guards against a misheard voice last name renaming an established contact.
import assert from 'assert';

// Env the module reads at import time (handler is not exercised here).
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test';

const { pickTrustedName } = await import('../api/ghl-sync.js');

const cases = [
  // [established, voice, expected, why]
  ['', 'Chris Morning', 'Chris Morning', 'new caller: nothing to protect, use the voice name'],
  ['Chris Borden', '', 'Chris Borden', 'empty voice name never blanks an established name'],
  ['Chris Borden', 'Chris Morning', 'Chris Borden', '539 core: misheard last name must not rename'],
  ['Chris Borden', 'Chris Boarding', 'Chris Borden', 'another real mis-transcription kept out'],
  ['Chris Borden', 'Chris Aborted', 'Chris Borden', 'another real mis-transcription kept out'],
  ['Chris', 'Chris Borden', 'Chris Borden', 'enrichment: same first name, adds a last name'],
  ['Chris Borden', 'Chris A Borden', 'Chris A Borden', 'enrichment: same first name, strictly more words'],
  ['Chris Borden', 'Dana Smith', 'Chris Borden', 'different first name is not a correction, keep established'],
  ['Chris Borden', 'Chris Borden', 'Chris Borden', 'identical name is a no-op'],
  ['chris borden', 'CHRIS Morning', 'chris borden', 'first-name compare is case-insensitive'],
  ['  Chris Borden  ', '  Chris Morning  ', 'Chris Borden', 'surrounding whitespace is trimmed'],
  [null, null, '', 'both missing resolves to empty string'],
  ['Chris Borden', 'Christopher Borden', 'Chris Borden', 'different first token (Chris vs Christopher) is not enrichment'],
];

let failed = 0;
for (const [est, voice, expected, why] of cases) {
  const got = pickTrustedName(est, voice);
  try {
    assert.strictEqual(got, expected);
    console.log(`  ok: ${why}`);
  } catch {
    failed++;
    console.error(`FAIL: ${why}\n   established=${JSON.stringify(est)} voice=${JSON.stringify(voice)}\n   expected=${JSON.stringify(expected)} got=${JSON.stringify(got)}`);
  }
}

if (failed) {
  console.error(`\n${failed} case(s) failed`);
  process.exit(1);
}
console.log(`\nAll ${cases.length} pickTrustedName cases passed.`);
