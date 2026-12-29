// Unit tests for the 1086 follow-up inference helpers in api/ghl-sync.js.
// Run: node tests/ghl-sync-followup-group.test.mjs   (no network)
// Inference-only: these pick a cadence group, draft a check-in SMS, and
// summarise next needs from fields the call already produced.
import assert from 'assert';

// Env the module reads at import time (handler is not exercised here).
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test';

const { pickFollowUpGroup, buildNextNeeds, buildCheckInMessage } =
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

// --- pickFollowUpGroup -----------------------------------------------------
check('vendor fork always wins',
  pickFollowUpGroup({ isVendor: true, investorStage: 'Active Investor' }), 'vendor');

check('active investor with a match -> acting_now',
  pickFollowUpGroup({ investorStage: 'Active Investor', vendorMatches: 'Conventus' }), 'acting_now');

check('experienced investor -> acting_now',
  pickFollowUpGroup({ investorStage: 'Experienced Investor', recommendedNext: 'Join Tuesday meeting' }), 'acting_now');

check('veteran -> acting_now',
  pickFollowUpGroup({ investorStage: 'Veteran', educatorMatch: 'Blair' }), 'acting_now');

check('getting started -> preparing',
  pickFollowUpGroup({ investorStage: 'Getting Started', recommendedNext: 'Attend the next meetup' }), 'preparing');

check('exploring -> deciding',
  pickFollowUpGroup({ investorStage: 'Exploring', recommendedNext: 'Come see a meeting' }), 'deciding');

check('lowercase stage variant still maps',
  pickFollowUpGroup({ investorStage: 'active', vendorMatches: 'x' }), 'acting_now');

check('delivered but unknown/blank stage -> deciding (gentlest default)',
  pickFollowUpGroup({ investorStage: '', recommendedNext: 'something' }), 'deciding');

check('deadline language overrides the stage cadence -> urgent',
  pickFollowUpGroup({ investorStage: 'Getting Started', blocker: 'capital', summary: 'house is under contract, closing next week', recommendedNext: 'call a hard money lender' }), 'urgent');

check('emergency keyword in goals -> urgent',
  pickFollowUpGroup({ investorStage: 'Exploring', goals: 'need funding ASAP', recommendedNext: 'x' }), 'urgent');

check('urgent only fires when something was delivered (else it is a cut-short)',
  pickFollowUpGroup({ investorStage: 'Active Investor', blocker: 'foreclosure deadline', callDurationSecs: 8 }), 'hangup');

check('nothing delivered + very short call -> hangup',
  pickFollowUpGroup({ investorStage: 'Exploring', callDurationSecs: 10 }), 'hangup');

check('nothing delivered + technical drop -> hangup',
  pickFollowUpGroup({ investorStage: 'Active Investor', endedReason: 'pipeline-error-openai-llm-failed', callDurationSecs: 40 }), 'hangup');

check('nothing delivered + silence timeout -> hangup',
  pickFollowUpGroup({ endedReason: 'silence-timed-out', callDurationSecs: 30 }), 'hangup');

check('real conversation, normal end, but no recommendation -> cannot_place',
  pickFollowUpGroup({ investorStage: 'Active Investor', blocker: 'deals', summary: 'long chat about wholesaling', endedReason: 'customer-ended-call', callDurationSecs: 180 }), 'cannot_place');

check('customer-ended-call is NOT treated as a hangup by itself (it is the normal ending)',
  pickFollowUpGroup({ investorStage: 'Getting Started', recommendedNext: 'attend meeting', endedReason: 'customer-ended-call', callDurationSecs: 200 }), 'preparing');

check('empty everything -> hangup (no signal at all)',
  pickFollowUpGroup({}), 'hangup');

// --- buildNextNeeds --------------------------------------------------------
check('next needs prefers the recommended next step',
  buildNextNeeds({ recommendedNext: 'Call a hard money lender', blocker: 'capital' }), 'Call a hard money lender');

check('next needs falls back to specificNeed/blocker/goals joined',
  buildNextNeeds({ specificNeed: 'find a GC', blocker: 'team', goals: 'flip 3 houses' }), 'find a GC; team; flip 3 houses');

check('next needs collapses whitespace',
  buildNextNeeds({ recommendedNext: 'line one\n   line two' }), 'line one line two');

check('next needs empty when nothing present',
  buildNextNeeds({}), '');

// --- buildCheckInMessage ---------------------------------------------------
const hangupMsg = buildCheckInMessage('hangup', 'Dana', 'anything');
check('hangup gets no check-in text', hangupMsg, '');
check('vendor gets no check-in text', buildCheckInMessage('vendor', 'Dana', 'x'), '');

const decidingMsg = buildCheckInMessage('deciding', 'Dana Smith', 'come to a meeting');
check('deciding check-in uses first name only',
  decidingMsg.startsWith('Hi Dana,'), true);
check('deciding check-in includes the next step',
  decidingMsg.includes('come to a meeting'), true);
check('check-in closes with Mahalo',
  decidingMsg.trim().endsWith('Mahalo.'), true);
check('check-in has no em dash',
  decidingMsg.includes('\u2014'), false);
check('check-in has no URL',
  /https?:\/\//.test(decidingMsg), false);

const noNeedMsg = buildCheckInMessage('acting_now', '', '');
check('missing name falls back to "there"',
  noNeedMsg.startsWith('Hi there,'), true);
check('no next need uses the generic tail',
  noNeedMsg.includes('where you are with your investing goals'), true);

const cantPlaceMsg = buildCheckInMessage('cannot_place', 'Sam', 'find a lender');
check('cannot_place has its own wording',
  cantPlaceMsg.includes('still working on finding the right person'), true);

if (failed) {
  console.error(`\n${failed} case(s) failed`);
  process.exit(1);
}
console.log('\nAll follow-up inference cases passed.');
