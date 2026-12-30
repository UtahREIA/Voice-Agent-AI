// Every service choice in GHL must be findable, and look-alike services must not
// be mixed up. Run: node tests/ghl-new-services.test.mjs (no network)
import assert from 'assert';
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test';
const { readServiceOptions, syncFieldOptions } = await import('../api/lib/field-options.js');
const S = { serves_statewide: true };
let vendors = [];
globalThis.fetch = async (url) => ({ ok: true, status: 200, json: async () => String(url).includes('ghl_vendor_resources') ? vendors : [] });
const { default: handler } = await import('../api/find-resources.js');
async function ask(service, extra = {}) {
  let out; const res = { setHeader() {}, status() { return this; }, json(o) { out = o; return this; }, end() { return this; } };
  await handler({ method: 'POST', body: { needs: [{ type: 'vendor', service, city: 'Provo', ...extra }] } }, res);
  return JSON.parse(out.result).needs[0].matches.map(m => m.name);
}
let failed = 0;
const t = async (name, fn) => { try { await fn(); console.log('ok  ', name); } catch (e) { failed++; console.log('FAIL', name, '|', e.message.slice(0, 200)); } };
const team = (...k) => ({ team_vendors: k }), con = (k) => ({ team_vendors: ['contractor'], contractor_speciality: k }), att = (k) => ({ team_vendors: ['attorney'], attorney_subclass: [k] });
const V = (name, f) => ({ ghl_record_id: name, company_name: name, ...S, ...f });
vendors = [
  V('Property Ins', team('insurance')), V('Life Ins', team('life_insurance')), V('Health Ins', team('health_insurance')),
  V('Home Insp', team('home_inspector')), V('Com Insp', team('inspector_commercial')),
  V('Res Appr', team('appraiser')), V('Com Appr', team('appraiser_commercial')),
  V('RE Agent', { deals_opportunities: ['real_estate_agent'] }), V('Com Broker', { deals_opportunities: ['commercial_broker'] }),
  V('Com Mortgage', { funding_financial: ['mortgage_broker'], loan_product: ['commercial_mortgage'] }),
  V('Coordinator', { deals_opportunities: ['transaction_coordinator'] }),
  V('Estate Atty', att('estate__trust_attorney')), V('Deal Atty', att('real_estate_transaction_attorney')),
  V('Supplies', team('building_supplies')), V('Photo', team('photographer__videographer')), V('VA Agency', team('virtual_assistant_agency')),
  V('SEO', { education_tech_tools: ['seo__geo__aeo'] }), V('Web', { education_tech_tools: ['website_development'] }),
  ...['asbestos_remediation','countertop_installer','deck__patio_builder','excavation__grading','fencing_contractor','fire_sprinkler','garage_door_installer','glass__shower_doors','gutter_installer','insulation_contractor','masonry','meth_remediation','paving__asphalt','pest_control','railings_custom','siding_contractor','smart_home__low_voltage','trim__finish_carpenter','window__door_installer','restoration_mold_fire_water_damage','landscaping__irrigation','drywall_sheetrock'].map(k => V(k, con(k)))
];
const first = [
  ['life insurance', 'Life Ins'], ['life insurance agent', 'Life Ins'], ['health insurance', 'Health Ins'], ['health insurance broker for self-employed', 'Health Ins'],
  ['landlord insurance', 'Property Ins'], ['insurance', 'Property Ins'], ['builders risk insurance', 'Property Ins'],
  ['home inspector', 'Home Insp'], ['commercial building inspector', 'Com Insp'], ['appraiser', 'Res Appr'], ['commercial appraiser', 'Com Appr'],
  ['commercial real estate broker', 'Com Broker'], ['commercial mortgage broker', 'Com Mortgage'], ['commercial loan', 'Com Mortgage'], ['real estate agent', 'RE Agent'],
  ['transaction coordinator', 'Coordinator'], ['estate planning attorney', 'Estate Atty'], ['real estate attorney', 'Deal Atty'],
  ['building supplies', 'Supplies'], ['real estate photographer', 'Photo'], ['virtual assistant', 'VA Agency'], ['SEO help', 'SEO'], ['website development', 'Web'],
  ['asbestos removal', 'asbestos_remediation'], ['countertop installer', 'countertop_installer'], ['deck builder', 'deck__patio_builder'], ['excavation contractor', 'excavation__grading'],
  ['fence contractor', 'fencing_contractor'], ['fire sprinkler contractor', 'fire_sprinkler'], ['garage door repair', 'garage_door_installer'], ['shower door installer', 'glass__shower_doors'],
  ['gutter installer', 'gutter_installer'], ['insulation contractor', 'insulation_contractor'], ['masonry contractor', 'masonry'], ['meth cleanup', 'meth_remediation'],
  ['asphalt paving', 'paving__asphalt'], ['pest control', 'pest_control'], ['exterminator', 'pest_control'], ['custom railings', 'railings_custom'], ['siding contractor', 'siding_contractor'],
  ['smart home installer', 'smart_home__low_voltage'], ['finish carpenter', 'trim__finish_carpenter'], ['window installer', 'window__door_installer']
];
for (const [s, want] of first) await t(`${s} -> ${want}`, async () => { const n = await ask(s); assert.equal(n[0], want, 'got ' + n.join(' | ')); });
await t('insurance kinds never mix', async () => {
  for (const [s, ok] of [['life insurance', 'Life Ins'], ['health insurance', 'Health Ins'], ['landlord insurance', 'Property Ins']]) assert.deepEqual(await ask(s), [ok]); });
await t('no life partner yet: nobody, not the property agency', async () => {
  const keep = vendors; vendors = vendors.filter(v => v.company_name !== 'Life Ins');
  assert.deepEqual(await ask('life insurance agent'), []); vendors = keep; });
await t('inspector for a commercial property', async () => assert.deepEqual(await ask('inspector', { property_type: 'commercial' }), ['Com Insp']));

await t('GHL field list: services read, unknown dropdown reported', () => {
  const r = readServiceOptions([
    { fieldKey: 'custom_objects.vendor_resources.team__vendors_partner', name: 'Team', options: [{ key: 'life_insurance', label: 'Life Insurance' }] },
    { fieldKey: 'custom_objects.vendor_resources.rental_types', name: 'Rental', options: [{ key: 'longterm', label: 'x' }] },
    { fieldKey: 'custom_objects.vendor_resources.brand_new', name: 'New', options: [{ key: 'a', label: 'A' }] },
    { fieldKey: 'custom_objects.vendor_resources.company_name', name: 'Name' }]);
  assert.equal(r.rows.length, 1); assert.equal(r.rows[0].option_label, 'Life Insurance'); assert.deepEqual(r.unknownFields, ['brand_new']); });
const { readMemberOptions, MEMBER_FIELD_KEYS } = await import('../api/lib/field-options.js');
await t('questionnaire fields read, others ignored', () => {
  const r = readMemberOptions([{ fieldKey: 'contact.team__vendors', name: 'Team / Vendors (member)', picklistOptions: ['Life Insurance', 'Title / Closing / Escrow Officer'] }, { fieldKey: 'contact.call_reason', picklistOptions: ['x'] }]);
  assert.deepEqual(r.map(x => x.option_key), ['life_insurance', 'title__closing__escrow_officer']); assert.equal(Object.keys(MEMBER_FIELD_KEYS).length, 9); });
const run = async (partner, member) => { const calls = []; const out = await syncFieldOptions({ supabaseUrl: 'https://s', supabaseKey: 'k', ghlKey: 'g', locationId: 'l',
  fetchImpl: async (u, o = {}) => { calls.push([o.method || 'GET', u, o.body]); return u.includes('object-key') ? partner : u.includes('leadconnector') ? member : { ok: true, status: 200 }; } }); return { out, writes: calls.filter(c => c[0] !== 'GET') }; };
const good = { ok: true, json: async () => ({ fields: [{ fieldKey: 'x.team__vendors_partner', name: 'T', options: [{ key: 'insurance', label: 'I' }] }] }) };
const goodMember = { ok: true, json: async () => ({ customFields: [{ fieldKey: 'contact.team__vendors', name: 'T', picklistOptions: ['Insurance'] }] }) };
const denied = { ok: false, status: 403, text: async () => 'no' };
await t('partner rows never carry review_status, so a decision is not overwritten', async () => {
  const { out, writes } = await run(good, goodMember); assert.equal(out.ok, true); assert.equal(writes.length, 4);
  assert.ok(!/review_status|service_key/.test(writes[0][2])); assert.ok(/"object_key":"contact"/.test(writes[2][2])); });
await t('one side refused: the other still saves, nothing retired on the refused side', async () => {
  const { out, writes } = await run(denied, goodMember); assert.equal(out.ok, false); assert.equal(out.member.ok, true); assert.equal(writes.length, 2);
  assert.ok(writes.every(w => !w[1].includes('vendor_resources'))); });
await t('empty lists retire nothing', async () => {
  const empty = { ok: true, json: async () => ({ fields: [], customFields: [] }) }; const { writes } = await run(empty, empty); assert.equal(writes.length, 0); });
console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
