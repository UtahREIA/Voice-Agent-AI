// Regression tests for api/find-resources.js scored matching, from Chris's
// 2026-12-21 test calls:
//   1062 — the lookup returned the WRONG KIND of vendor (cards 75, 79)
//   1063 — TESTING fixtures outranked real enrolled partners (card 81)
// Run: node tests/find-resources-kind-gate.test.mjs   (no network; Supabase mocked)
import assert from 'assert';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test';
delete process.env.FIND_EXCLUDE_TEST_RECORDS; // testing phase: TESTING fixtures are IN the pool

// Minimal slice mirroring the real records behind the three bug cards.
const VENDORS = [
  // "JMOSS" has no TESTING in its name, so it is treated as a real partner.
  { ghl_record_id: 'jmoss', company_name: 'JMOSS', team_vendors: ['attorney'],
    attorney_subclass: ['real_estate_transaction_attorney', 'asset_protection_attorney', 'real_estate_litigation_attorney', 'business__corporate_attorney'],
    serves_statewide: true },
  // the correct tax kind
  { ghl_record_id: 'cpa', company_name: 'Accountant Tax Specialist TESTING', funding_financial: ['accountant__tax_specialist'] },
  // a trade
  { ghl_record_id: 'elec', company_name: 'Electrician TESTING', contractor_speciality: 'electrician' },
  // a DSCR lender whose heloc__home_equity product must NOT match "... home"
  { ghl_record_id: 'dscr', company_name: 'Dscr Loan TESTING', funding_financial: ['mortgage_broker'],
    loan_product: ['1099__pl', 'blanket__portfolio', 'bridge', 'commercial_mortgage', 'heloc__home_equity'] },
  // insurer: a real partner and a TESTING fixture of the same kind
  { ghl_record_id: 'ins_test', company_name: 'Insurance TESTING', team_vendors: ['insurance'] },
  { ghl_record_id: 'mariah', company_name: 'Mariah Insurance Agency Inc', team_vendors: ['insurance'] },
];

globalThis.fetch = async (url) => ({ ok: true, status: 200, json: async () => (String(url).includes('ghl_vendor_resources') ? VENDORS : []) });
const { default: handler } = await import('../api/find-resources.js');

async function lookup(needs) {
  let out;
  const res = { setHeader() {}, status() { return this; }, json(o) { out = o; return this; }, end() { return this; } };
  await handler({ method: 'POST', body: { needs } }, res);
  return JSON.parse(out.result).needs;
}
async function first(service, extra = {}) {
  const [n] = await lookup([{ type: 'vendor', service, ...extra }]);
  return { status: n.status, names: (n.matches || []).map(m => m.name) };
}

let failed = 0;
function check(label, fn) { try { fn(); console.log('ok  ', label); } catch (e) { failed++; console.log('FAIL', label, '-', e.message); } }

// 1062 card 79: a tax request must not return a real-estate attorney.
{
  const r = await first('real estate tax professional');
  check('79 real estate tax professional -> tax pro, not attorney', () => {
    assert.ok(!r.names.includes('JMOSS'), 'returned JMOSS');
    assert.ok(!r.names.includes('Real Estate Transaction Attorney TESTING'), 'returned a transaction attorney');
    assert.equal(r.names[0], 'Accountant Tax Specialist TESTING', 'first = ' + r.names.join(' | '));
  });
}

// 1062 card 75: an electrician request must not return a lender via an incidental word ("home").
{
  const r = await first('electrician for panel replacement in a single family home', { city: 'Ogden' });
  check('75 electrician ... single family home -> electrician, not a lender', () => {
    assert.ok(!r.names.includes('Dscr Loan TESTING'), 'returned Dscr Loan TESTING');
    assert.equal(r.names[0], 'Electrician TESTING', 'first = ' + r.names.join(' | '));
  });
}

// 1063 card 81: a real enrolled partner outranks a TESTING fixture of the same kind.
{
  const r = await first('landlord insurance');
  check('81 landlord insurance -> real insurer ranks above TESTING', () => {
    assert.equal(r.status, 'ok', 'status ' + r.status);
    assert.equal(r.names[0], 'Mariah Insurance Agency Inc', 'first = ' + r.names.join(' | '));
  });
}

// Guard: the kind gate must NOT break a legitimate same-kind request.
{
  const r = await first('real estate attorney');
  check('guard: real estate attorney still returns the attorney', () => {
    assert.equal(r.status, 'ok', 'status ' + r.status);
    assert.equal(r.names[0], 'JMOSS', 'first = ' + r.names.join(' | '));
  });
}

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
