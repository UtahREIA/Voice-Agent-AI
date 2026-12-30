// Exact-problem match test. Run: node tests/find-resources-exact-problem.test.mjs (no network)
import assert from 'assert';
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test';
const state = { serves_statewide: true };
const vendors = [
  { ghl_record_id: 'newmark', company_name: 'Newmark', funding_financial: ['mortgage_broker'], property_types: ['apartments_5_or_more_units', 'commercial_retail_office_industrial'], other_vendor_services: 'Direct Multifamily Fannie Mae & Freddie Mac Lender ($5mm+)', ...state },
  { ghl_record_id: 'kai', company_name: 'KAI Mortgage', funding_financial: ['mortgage_broker'], ...state },
  { ghl_record_id: 'plain', company_name: 'No Profile Mortgage', funding_financial: ['mortgage_broker'], ...state },
  { ghl_record_id: 'gcA', company_name: 'Core Contractor', team_vendors: ['contractor'], contractor_speciality: 'general_contractor', ...state },
  { ghl_record_id: 'gcB', company_name: 'Helper Contractor', team_vendors: ['contractor'], contractor_speciality: 'general_contractor', ...state },
  { ghl_record_id: 'lawn', company_name: 'Lawn Squad', other_vendor_services: 'Lawn Fertilization, Weed Control, Lawn Pest and Disease control', ...state },
  { ghl_record_id: 'pros', company_name: 'Service Pros', other_vendor_services: 'Building Maintenance, sewer & drain camera inspection', ...state },
  { ghl_record_id: 'mold', company_name: 'Restoration TESTING', team_vendors: ['contractor'], contractor_speciality: 'restoration_mold_fire_water_damage' }
];
const P = (id, key, level = 'core', extra = {}) => ({ ghl_vendor_resource_id: id, situation_key: key, level, is_active: true, ...extra });
let profiles = [
  P('newmark', 'commercial_loan', 'core', { min_amount: 5000000, min_note: '$5 million for apartments' }),
  P('kai', 'self_employed_loan'), P('kai', 'first_rental_loan', 'can_help'),
  P('gcA', 'flip_rehab'), P('gcB', 'flip_rehab', 'can_help')
];
const library = ['commercial_loan', 'self_employed_loan', 'first_rental_loan', 'flip_rehab', 'kitchen_bath_remodel', 'exterior_and_landscape'].map(key => ({ key, urgent: false }))
  .concat([{ key: 'water_fire_mold_damage', urgent: true }]);
globalThis.fetch = async (url) => { const u = String(url); return { ok: true, status: 200, json: async () =>
  u.includes('ghl_vendor_resources') ? vendors : u.includes('partner_situations') ? profiles : u.includes('situation_library') ? library : [] }; };
const { default: handler } = await import('../api/find-resources.js');
async function ask(need) {
  let out; const res = { setHeader() {}, status() { return this; }, json(o) { out = o; return this; }, end() { return this; } };
  await handler({ method: 'POST', body: { needs: [{ type: 'vendor', city: 'Provo', ...need }] } }, res);
  const n = JSON.parse(out.result).needs[0]; return { ...n, names: n.matches.map(m => m.name) };
}
let failed = 0;
const t = async (name, fn) => { try { await fn(); console.log('ok  ', name); } catch (e) { failed++; console.log('FAIL', name, '|', e.message); } };

await t('plain mortgage broker request never returns Newmark', async () => {
  const r = await ask({ service: 'mortgage broker' }); assert.ok(!r.names.includes('Newmark')); assert.equal(r.status, 'ok'); });
await t('commercial mortgage broker still returns Newmark', async () => {
  assert.ok((await ask({ service: 'commercial mortgage broker', property_type: 'commercial' })).names.includes('Newmark')); });
await t('commercial loan problem: Newmark first, an exact fit, with the minimum', async () => {
  const r = await ask({ service: 'commercial mortgage broker', problem: 'commercial_loan', property_type: 'apartments' });
  assert.equal(r.names[0], 'Newmark'); assert.equal(r.matches[0].closest_fit, false); assert.match(r.matches[0].minimum, /5 million/); });
await t('commercial loan too small: no Newmark', async () => {
  assert.ok(!(await ask({ service: 'commercial mortgage broker', problem: 'commercial_loan', amount: 800000 })).names.includes('Newmark'));
  assert.ok(!(await ask({ service: 'commercial mortgage broker', problem: 'commercial_loan', amount: '$1.2M' })).names.includes('Newmark')); });
await t('commercial loan big enough: Newmark', async () => {
  assert.equal((await ask({ service: 'commercial mortgage broker', problem: 'commercial_loan', amount: '6 million' })).names[0], 'Newmark'); });
await t('DSCR problem: KAI first, never Newmark', async () => {
  const r = await ask({ service: 'mortgage broker for DSCR loans', problem: 'self_employed_loan' });
  assert.equal(r.names[0], 'KAI Mortgage'); assert.ok(!r.names.includes('Newmark')); });
await t('core beats can help', async () => {
  for (let i = 0; i < 20; i++) assert.deepEqual((await ask({ service: 'general contractor', problem: 'flip_rehab' })).names, ['Core Contractor', 'Helper Contractor']); });
await t('problem not in any profile and not urgent: profiled partners drop out', async () => {
  assert.equal((await ask({ service: 'general contractor', problem: 'kitchen_bath_remodel' })).status, 'no_match'); });
await t('same request when urgent: closest fit', async () => {
  const r = await ask({ service: 'general contractor', problem: 'kitchen_bath_remodel', urgent: true });
  assert.equal(r.status, 'ok'); assert.ok(r.matches.every(m => m.closest_fit)); });
await t('unknown problem key is ignored', async () => {
  assert.equal((await ask({ service: 'general contractor', problem: 'made_up' })).status, 'ok'); });
await t('no profiles loaded: matched the old way', async () => {
  const keep = profiles; profiles = [];
  assert.equal((await ask({ service: 'mortgage broker', problem: 'commercial_loan' })).status, 'ok'); profiles = keep; });
await t('Other Vendor Services: weed control and lawn care find Lawn Squad', async () => {
  assert.deepEqual((await ask({ service: 'weed control' })).names, ['Lawn Squad']);
  assert.deepEqual((await ask({ service: 'lawn care' })).names, ['Lawn Squad']); });
await t('Other Vendor Services: sewer camera inspection finds Service Pros', async () => {
  assert.deepEqual((await ask({ service: 'sewer camera inspection' })).names, ['Service Pros']); });
await t('Other Vendor Services: a home inspector request does not', async () => {
  assert.ok(!(await ask({ service: 'home inspector' })).names.includes('Service Pros')); });
await t('Other Vendor Services: a partial word match is not enough', async () => {
  assert.equal((await ask({ service: 'pest exterminator' })).status, 'no_match'); });
console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
