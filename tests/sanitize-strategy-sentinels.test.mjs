// Regression test: sanitizeStrategies drops bare "no strategy" sentinels.
// Run: node tests/sanitize-strategy-sentinels.test.mjs   (no network)
// Live leak: call 01a29b3f (2026-12-22) saved strategies=["none"] because the
// 698 prose guard misses short sentinels (<=4 words, no narration word).
import assert from 'assert';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test';

const { sanitizeStrategies } = await import('../api/ghl-sync.js');

let failed = 0;
const check = (why, got, expected) => {
  try {
    assert.deepStrictEqual(got, expected);
    console.log(`  ok: ${why}`);
  } catch {
    failed++;
    console.error(`FAIL: ${why}\n   expected=${JSON.stringify(expected)} got=${JSON.stringify(got)}`);
  }
};

check('repro: bare "none" is dropped', sanitizeStrategies(['none']), []);
check('case-insensitive sentinel', sanitizeStrategies(['None']), []);
check('n/a dropped', sanitizeStrategies(['N/A']), []);
check('na dropped', sanitizeStrategies(['na']), []);
check('unknown dropped', sanitizeStrategies(['unknown']), []);
check('no strategies dropped', sanitizeStrategies(['no strategies']), []);
check('null/undefined literals dropped', sanitizeStrategies(['null', 'undefined']), []);

check('sentinel removed but real strategies kept',
  sanitizeStrategies(['none', 'fix_and_flip', 'buy_and_hold']), ['fix_and_flip', 'buy_and_hold']);

check('comma-string input with a sentinel',
  sanitizeStrategies('none, wholesaling'), ['wholesaling']);

// Guard against over-reach: real tokens that merely contain a sentinel substring
// must survive (only an exact, whole-value match is a sentinel).
check('does not drop tokens that merely contain a sentinel word',
  sanitizeStrategies(['notes_lending', 'nomad']), ['notes_lending', 'nomad']);

check('normal strategies pass through unchanged',
  sanitizeStrategies(['fix_and_flip', 'brrrr']), ['fix_and_flip', 'brrrr']);

if (failed) {
  console.error(`\n${failed} case(s) failed`);
  process.exit(1);
}
console.log('\nAll sanitize-strategy-sentinel cases passed.');
