// Regression test for the short-call guessed-strategy guard in api/ghl-sync.js.
// Run: node tests/short-call-strategy-guess.test.mjs   (no network)
// Dec 11 daily review: a 34s "buying a duplex" call saved house_hacking (a
// topic Lani raised, not the caller), and the next call's greeting recited it.
import assert from 'assert';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test';

const { filterShortCallStrategies, callerWords, callDurationSecsFromPayload } =
  await import('../api/ghl-sync.js');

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

// The real reproduction transcript (call 01a2630b-184e, 34s). The caller never
// said "house hack"; Lani introduced it in an AI turn.
const reproTranscript =
  'AI: Aloha, I am Lani, the Utah REIA AI assistant. What can I help you with today?\n' +
  'User: Uh, yeah, hi, I am thinking about buying a duplex.\n' +
  'AI: That sounds like a solid direction to explore. Who am I speaking with?\n' +
  'User: Uh, this is Chris.\n' +
  'AI: Hey Chris, are you thinking about living in one of the units and renting the other? That is house hacking.';

check('repro: house_hacking guess dropped on a 34s call (caller never said it)',
  filterShortCallStrategies(['house_hacking'], { callDurationSecs: 34, transcript: reproTranscript }),
  []);

check('callerWords ignores AI turns (house hack only appears in an AI line)',
  /house hack/.test(callerWords(reproTranscript)), false);

check('callerWords keeps caller content',
  callerWords(reproTranscript).includes('buying a duplex'), true);

// Long call: trusted as-is even if uncorroborated.
check('long call passes strategies through unchanged',
  filterShortCallStrategies(['buy_and_hold'], { callDurationSecs: 299, transcript: 'AI: hi\nUser: yes' }),
  ['buy_and_hold']);

check('duration exactly at the floor (60s) is not guarded',
  filterShortCallStrategies(['house_hacking'], { callDurationSecs: 60, transcript: 'User: hello' }),
  ['house_hacking']);

// Short call where the caller DID name it -> kept.
check('short call keeps a strategy the caller named (flip)',
  filterShortCallStrategies(['fix_and_flip'], { callDurationSecs: 40, transcript: 'User: I want to flip a house' }),
  ['fix_and_flip']);

check('short call keeps buy_and_hold when caller says rental',
  filterShortCallStrategies(['buy_and_hold'], { callDurationSecs: 45, transcript: 'User: I am going to rent it out and hold it' }),
  ['buy_and_hold']);

// Short call, mixed: keep the corroborated one, drop the guess.
check('short call keeps the named strategy and drops the guess',
  filterShortCallStrategies(['buy_and_hold', 'house_hacking'], { callDurationSecs: 50, transcript: 'User: I just want a rental property to hold' }),
  ['buy_and_hold']);

// Safety: never strip when we cannot judge.
check('unknown duration passes through unchanged',
  filterShortCallStrategies(['house_hacking'], { callDurationSecs: null, transcript: 'User: hi' }),
  ['house_hacking']);

check('empty transcript on a short call passes through (no caller words to check)',
  filterShortCallStrategies(['house_hacking'], { callDurationSecs: 20, transcript: '' }),
  ['house_hacking']);

check('non-array input yields empty array',
  filterShortCallStrategies(undefined, { callDurationSecs: 10, transcript: 'User: hi' }),
  []);

check('unknown token falls back to its own words (short call, not said -> dropped)',
  filterShortCallStrategies(['land_development'], { callDurationSecs: 20, transcript: 'User: just looking around' }),
  []);

// callDurationSecsFromPayload fallback chain.
check('duration from durationSeconds',
  callDurationSecsFromPayload({ message: { durationSeconds: 42.6 } }), 43);
check('duration from durationMs',
  callDurationSecsFromPayload({ message: { durationMs: 90000 } }), 90);
check('duration from startedAt/endedAt',
  callDurationSecsFromPayload({ message: { startedAt: '2026-12-11T00:00:00Z', endedAt: '2026-12-11T00:00:33Z' } }), 33);
check('duration null when nothing present',
  callDurationSecsFromPayload({ message: {} }), null);

if (failed) {
  console.error(`\n${failed} case(s) failed`);
  process.exit(1);
}
console.log('\nAll short-call strategy-guard cases passed.');
