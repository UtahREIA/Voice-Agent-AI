/**
 * field-options.js - keeps ghl_field_options equal to the dropdown choices on
 * the GHL Vendor Partner object, so a service Chris adds in GHL is noticed.
 *
 * New choice: inserted with review_status 'new' (the daily check proposes a seat
 * and a caller problem for it). Choice removed in GHL: is_active = false, never
 * deleted. review_status, service_key and notes belong to people and are never
 * overwritten here. Any failure is returned, never thrown, so it cannot break
 * the nightly sync, and nothing is retired unless GHL returned a real list.
 *
 * The matching Investor's Questionnaire dropdowns on the contact are copied too
 * (object_key 'contact', review_status 'not_a_service'), so the daily check can
 * see when a choice exists on one side and not the other.
 */
const OBJECT_KEY = 'custom_objects.vendor_resources';
// Fields that list services. Other dropdowns (status, membership) are not services.
export const SERVICE_FIELD_KEYS = new Set([
  'deals__opportunities_partner', 'funding__financial_partner', 'team__vendors_partner',
  'attorney_subclass_partner', 'contractor_specility', 'operations_partner',
  'development__land_partner', 'education_technology__tools_partner',
  // Loan types, not services. Copied so both sides can be compared; the daily
  // check marks a new one 'not_a_service'.
  'loan_product_partner'
]);
// Known dropdowns that are not services. Anything outside both sets is a field
// nobody has wired up, and gets reported.
export const OTHER_FIELD_KEYS = new Set([
  'membership_type', 'company_status', 'enroll_vendor_match', 'affiliate_partner',
  'vendor_assesment_approval', 'partner_assessment_submitted',
  'which_types_of_investors_do_you_typically_work_with', 'property_types', 'project_types',
  'rental_types', 'will_not_serve', 'area_serviced', 'approval_status'
]);

// Contact (member) dropdown -> the partner dropdown it must match.
export const MEMBER_FIELD_KEYS = {
  deals__opportunities: 'deals__opportunities_partner', funding__financial: 'funding__financial_partner',
  loan_product: 'loan_product_partner', team__vendors: 'team__vendors_partner',
  attorney_subclass: 'attorney_subclass_partner', contractor_speciality_member: 'contractor_specility',
  operations_members: 'operations_partner', development__land: 'development__land_partner',
  education__tools: 'education_technology__tools_partner'
};
const cleanKey = (label) => String(label).trim().toLowerCase().replace(/[^a-z0-9 _]/g, '').replace(/ /g, '_');

/** Contact field list -> rows. Contact choices are plain labels with no key. Pure. */
export function readMemberOptions(fields) {
  const rows = [];
  for (const f of Array.isArray(fields) ? fields : []) {
    const key = String(f.fieldKey || '').replace(/^contact\./, '');
    if (!MEMBER_FIELD_KEYS[key]) continue;
    for (const o of (f.picklistOptions || f.options || [])) {
      const label = typeof o === 'string' ? o : (o.label || o.name || o.key);
      if (label) rows.push({ object_key: 'contact', field_key: key, field_name: f.name || key, option_key: cleanKey(label), option_label: String(label) });
    }
  }
  return rows;
}

/** GHL field list -> { rows, unknownFields }. Pure. */
export function readServiceOptions(fields) {
  const rows = [], unknownFields = [];
  for (const f of Array.isArray(fields) ? fields : []) {
    const options = Array.isArray(f.options) ? f.options : (Array.isArray(f.picklistOptions) ? f.picklistOptions : []);
    if (!options.length) continue;
    const key = String(f.fieldKey || '').split('.').pop();
    if (!SERVICE_FIELD_KEYS.has(key)) {
      if (!OTHER_FIELD_KEYS.has(key)) unknownFields.push(key || f.name || '?');
      continue;
    }
    for (const o of options) {
      const optionKey = typeof o === 'string' ? o : (o.key || o.value);
      if (!optionKey) continue;
      rows.push({ object_key: OBJECT_KEY, field_key: key, field_name: f.name || key,
        option_key: String(optionKey), option_label: typeof o === 'string' ? o : (o.label || String(optionKey)) });
    }
  }
  return { rows, unknownFields };
}

async function getJson(fetchImpl, url, ghlKey) {
  const r = await fetchImpl(url, { headers: { Authorization: `Bearer ${ghlKey}`, Version: '2021-07-28', Accept: 'application/json' } });
  if (!r.ok) {
    const t = await r.text();
    console.error('FIELD OPTIONS | GHL', r.status, t.slice(0, 160));
    return { error: `GHL ${r.status}` };
  }
  return { json: await r.json() };
}

// Save one object's choices, then mark the ones GHL no longer lists as inactive.
async function saveRows({ rows, objectKey, supabaseUrl, headers, fetchImpl, extra = {} }) {
  const now = new Date().toISOString();
  const unique = [...new Map(rows.map(x => [x.field_key + '|' + x.option_key, x])).values()];
  const up = await fetchImpl(`${supabaseUrl}/rest/v1/ghl_field_options?on_conflict=object_key,field_key,option_key`, {
    method: 'POST', headers: { ...headers, Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(unique.map(x => ({ ...x, ...extra, last_seen_at: now, is_active: true })))
  });
  if (!up.ok) return { ok: false, error: `save ${up.status}` };
  const fieldsSeen = [...new Set(unique.map(x => x.field_key))].join(',');
  const off = await fetchImpl(`${supabaseUrl}/rest/v1/ghl_field_options?object_key=eq.${objectKey}&field_key=in.(${fieldsSeen})&last_seen_at=lt.${encodeURIComponent(now)}&is_active=eq.true`, {
    method: 'PATCH', headers: { ...headers, Prefer: 'return=minimal' }, body: JSON.stringify({ is_active: false })
  });
  return { ok: off.ok, options: unique.length, ...(off.ok ? {} : { error: `retire ${off.status}` }) };
}

export async function syncFieldOptions({ supabaseUrl, supabaseKey, ghlKey, locationId, fetchImpl = fetch }) {
  const headers = { 'Content-Type': 'application/json', apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` };
  const out = {};
  try {
    const got = await getJson(fetchImpl, `https://services.leadconnectorhq.com/custom-fields/object-key/${OBJECT_KEY}?locationId=${locationId}`, ghlKey);
    if (got.error) out.partner = { ok: false, error: got.error };
    else {
      const { rows, unknownFields } = readServiceOptions(got.json.fields || got.json.customFields);
      out.partner = rows.length
        ? { ...(await saveRows({ rows, objectKey: OBJECT_KEY, supabaseUrl, headers, fetchImpl })), unknown_fields: unknownFields }
        : { ok: false, error: 'GHL returned no service choices' };
      if (unknownFields.length) console.warn('FIELD OPTIONS | dropdowns nobody has wired up:', unknownFields.join(', '));
    }
  } catch (e) { out.partner = { ok: false, error: e.message }; }
  try {
    const got = await getJson(fetchImpl, `https://services.leadconnectorhq.com/locations/${locationId}/customFields?model=contact`, ghlKey);
    if (got.error) out.member = { ok: false, error: got.error };
    else {
      const rows = readMemberOptions(got.json.customFields || got.json.fields);
      out.member = rows.length
        ? await saveRows({ rows, objectKey: 'contact', supabaseUrl, headers, fetchImpl, extra: { review_status: 'not_a_service' } })
        : { ok: false, error: 'GHL returned no questionnaire choices' };
    }
  } catch (e) { out.member = { ok: false, error: e.message }; }
  console.log('FIELD OPTIONS |', JSON.stringify(out));
  return { ok: !!(out.partner.ok && out.member.ok), ...out };
}
