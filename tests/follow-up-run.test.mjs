// Unit tests for the follow-up send job's pure helpers (no network).
// Run: node tests/follow-up-run.test.mjs
import assert from 'node:assert/strict';
import { last10, isTestingName, firstName, dueTouches, pickDraft } from '../api/lib/follow-up-run.js';

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('ok -', name); };

const NOW = new Date('2026-12-29T12:00:00Z');
const daysAgo = (d) => new Date(NOW.getTime() - d * 86400000).toISOString();

// --- last10 ---
ok('last10 strips formatting to last 10 digits', () => {
  assert.equal(last10('+1 (801) 555-1234'), '8015551234');
  assert.equal(last10('801.555.1234'), '8015551234');
  assert.equal(last10(''), '');
  assert.equal(last10(null), '');
});

// --- isTestingName ---
ok('isTestingName flags TESTING fixtures only', () => {
  assert.equal(isTestingName('TESTING'), true);
  assert.equal(isTestingName('Jane Testing'), true);
  assert.equal(isTestingName('Bob Jones'), false);
  assert.equal(isTestingName(''), false);
  assert.equal(isTestingName(null), false);
});

// --- firstName ---
ok('firstName returns first token or a safe default', () => {
  assert.equal(firstName('Jane Doe'), 'Jane');
  assert.equal(firstName('  Carlos '), 'Carlos');
  assert.equal(firstName(''), 'there');
  assert.equal(firstName('<unknown>'), 'there');
  assert.equal(firstName('unknown caller'), 'there');
});

// --- dueTouches ---
ok('cannot_place (sends_text=false) never produces a touch', () => {
  const timing = { sends_text: false, first_touch_days: null, second_touch_days: null };
  assert.deepEqual(dueTouches({ created_at: daysAgo(30) }, timing, NOW), []);
});

ok('single-touch group surfaces touch 1 only after its day', () => {
  const timing = { sends_text: true, first_touch_days: 7, second_touch_days: null }; // acting_now
  assert.equal(dueTouches({ created_at: daysAgo(8) }, timing, NOW).length, 1);
  assert.equal(dueTouches({ created_at: daysAgo(3) }, timing, NOW).length, 0);
  const t = dueTouches({ created_at: daysAgo(8) }, timing, NOW)[0];
  assert.equal(t.touch_number, 1);
  assert.match(t.scheduled_for, /^\d{4}-\d{2}-\d{2}$/);
});

ok('two-touch group surfaces both only once both days have passed', () => {
  const timing = { sends_text: true, first_touch_days: 30, second_touch_days: 90 }; // deciding
  assert.equal(dueTouches({ created_at: daysAgo(10) }, timing, NOW).length, 0);
  assert.equal(dueTouches({ created_at: daysAgo(40) }, timing, NOW).length, 1);
  const both = dueTouches({ created_at: daysAgo(95) }, timing, NOW);
  assert.equal(both.length, 2);
  assert.deepEqual(both.map(t => t.touch_number), [1, 2]);
});

ok('a null first_touch_days skips touch 1', () => {
  const timing = { sends_text: true, first_touch_days: null, second_touch_days: 44 };
  assert.deepEqual(dueTouches({ created_at: daysAgo(50) }, timing, NOW).map(t => t.touch_number), [2]);
});

ok('missing timing or bad date yields no touches', () => {
  assert.deepEqual(dueTouches({ created_at: daysAgo(10) }, null, NOW), []);
  assert.deepEqual(dueTouches({ created_at: 'not-a-date' }, { sends_text: true, first_touch_days: 1 }, NOW), []);
});

// --- pickDraft ---
ok('pickDraft prefers Claude text, then stored, then builder', () => {
  const call = { caller_name: 'Jane Doe', check_in_message: 'Stored draft. Mahalo.' };
  assert.deepEqual(pickDraft(call, { claudeText: 'From Claude. Mahalo.' }), { text: 'From Claude. Mahalo.', source: 'claude' });
  assert.deepEqual(pickDraft(call, {}), { text: 'Stored draft. Mahalo.', source: 'stored' });
  const b = pickDraft({ caller_name: 'Jane Doe' }, {});
  assert.equal(b.source, 'builder');
  assert.ok(b.text.startsWith('Hi Jane,'));
});

ok('builder fallback is brand-safe (Mahalo, no em dash, no URL)', () => {
  const b = pickDraft({ caller_name: '' }, {});
  assert.ok(b.text.includes('Mahalo'));
  assert.ok(!b.text.includes('\u2014'));   // no em dash
  assert.ok(!/https?:\/\//i.test(b.text)); // no URL
  assert.ok(b.text.startsWith('Hi there,'));
});

console.log(`\n${n} tests passed`);
