// Tool-strategy regression test for api/find-resources.js (bug 949, 2026-12-10).
// Run: node tests/find-resources-tool-strategy.test.mjs   (no network; Supabase mocked)
//
// A "fix and flip" tool ask used to return The Fix & Flip Calculator (free) AND
// Lease Option Legal Forms (a paid payment link) because the forms bundle carries
// fix__flip as one of three topic tags. The paid link landed in the follow-up SMS.
// Tools must now lead with free / member resources and only surface a paid tool
// when no free tool fits the asked topic.
import assert from 'assert';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test';

// Subset of the live ghl_tools_resources rows (2026-12-10).
const T = (title, topics, paid, member, url) => ({
  ghl_record_id: title, resource_title: title, educational_topics: topics,
  educational_level: ['exploring__new', 'getting_started', 'active_investor', 'experienced_investor'],
  paid_resource: paid, membership_required: member, resource_url: url, is_active: true,
});
const tools = [
  T('The Fix& Flip Calculator', ['fix__flip'], false, true, 'https://utahreia.org/fixandflip-calculator'),
  T('Lease Option Legal Forms', ['buy__hold__rentals', 'creative_financing', 'fix__flip'], true, false, 'https://link.fastpaydirect.com/pay/x'),
  T("Investor's Package of Forms", ['buy__hold__rentals', 'brrrr', 'fix__flip'], true, false, 'https://pay/y'),
  T('BRRRR Calculator', ['buy__hold__rentals', 'brrrr'], false, true, 'https://utahreia.org/brrrr-lead'),
  T('Rental Property Calculator', ['buy__hold__rentals'], false, true, 'https://utahreia.org/rental-calculator'),
  T('Seller Financing Legal Forms', ['creative_financing'], true, false, 'https://pay/z'),
];

globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (opts.method === 'POST') return { ok: true, status: 201, json: async () => ({}) };
  const body = u.includes('ghl_tools_resources') ? tools : [];
  return { ok: true, status: 200, json: async () => body };
};
const { default: handler } = await import('../api/find-resources.js');

async function toolNames(topic) {
  let out;
  const res = { setHeader() {}, status() { return this; }, json(o) { out = o; return this; }, end() { return this; } };
  await handler({ method: 'POST', body: { needs: [{ type: 'tool', topic }] } }, res);
  const n = JSON.parse(out.result).needs[0];
  return { status: n.status, names: (n.matches || []).map(m => m.name) };
}

let failed = 0;
const check = (name, fn) => { try { fn(); console.log('ok  ', name); } catch (e) { failed++; console.log('FAIL', name, '-', e.message); } };

{
  const r = await toolNames('fix and flip');
  check('fix and flip: leads with the free calculator', () => {
    assert.strictEqual(r.status, 'ok');
    assert.strictEqual(r.names[0], 'The Fix& Flip Calculator');
  });
  check('fix and flip: no paid payment-link bundle in the results', () => {
    for (const bad of ['Lease Option Legal Forms', "Investor's Package of Forms"]) {
      assert.ok(!r.names.includes(bad), `should not return ${bad} (got: ${r.names.join(' | ')})`);
    }
  });
}

{
  const r = await toolNames('buy and hold rentals');
  check('buy and hold: still returns two free calculators (no regression)', () => {
    assert.strictEqual(r.status, 'ok');
    assert.strictEqual(r.names.length, 2);
    for (const good of r.names) {
      assert.ok(['Rental Property Calculator', 'BRRRR Calculator'].includes(good), `unexpected tool ${good}`);
    }
  });
}

{
  const r = await toolNames('creative financing');
  check('creative financing: paid forms still surface when no free tool fits', () => {
    assert.strictEqual(r.status, 'ok');
    assert.ok(r.names.includes('Seller Financing Legal Forms'), `got: ${r.names.join(' | ')}`);
  });
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
