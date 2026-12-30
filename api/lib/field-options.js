/**
 * field-options.js - keeps ghl_field_options equal to the dropdown choices on
 * the GHL Vendor Partner object, so a service Chris adds in GHL is noticed.
 *
 * New choice: inserted with review_status 'new' (the daily check proposes a seat
 * and a caller problem for it). Choice removed in GHL: is_active = false, never
 * deleted. review_status, service_key and notes belong to people and are never
 * overwritten here. Any failure is returned, never thrown, so it cannot break
 * the nightly sync, and nothing is retired unless GHL returned a real list.
 */
const OBJECT_KEY = 'custom_objects.vendor_resources';
// Fields that list services. Other dropdowns (status, membership) are not services.
export const SERVICE_FIELD_KEYS = new Set([
  'deals__opportunities_partner', 'funding__financial_partner', 'team__vendors_partner',
  'attorney_subclass_partner', 'contractor_specility', 'operations_partner',
  'development__land_partner', 'education_technology__tools_partner'
]);
// Known dropdowns that are not services. Anything outside both sets is a field
// nobody has wired up, and gets reported.
export const OTHER_FIELD_KEYS = new Set([
  'membership_type', 'company_status', 'enroll_vendor_match', 'affiliate_partner',
  'vendor_assesment_approval', 'partner_assessment_submitted', 'loan_product_partner',
  'which_types_of_investors_do_you_typically_work_with', 'property_types', 'project_types',
  'rental_types', 'will_not_serve', 'area_serviced', 'approval_status'
]);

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

export async function syncFieldOptions({ supabaseUrl, supabaseKey, ghlKey, locationId, fetchImpl = fetch }) {
  try {
    const r = await fetchImpl(`https://services.leadconnectorhq.com/custom-fields/object-key/${OBJECT_KEY}?locationId=${locationId}`,
      { headers: { Authorization: `Bearer ${ghlKey}`, Version: '2021-07-28', Accept: 'application/json' } });
    if (!r.ok) {
      const t = await r.text();
      console.error('FIELD OPTIONS | GHL', r.status, t.slice(0, 160));
      return { ok: false, error: `GHL ${r.status}` };
    }
    const j = await r.json();
    const { rows, unknownFields } = readServiceOptions(j.fields || j.customFields);
    if (!rows.length) return { ok: false, error: 'GHL returned no service choices' };
    const now = new Date().toISOString();
    const headers = { 'Content-Type': 'application/json', apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` };
    const up = await fetchImpl(`${supabaseUrl}/rest/v1/ghl_field_options?on_conflict=object_key,field_key,option_key`, {
      method: 'POST', headers: { ...headers, Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(rows.map(x => ({ ...x, last_seen_at: now, is_active: true })))
    });
    if (!up.ok) return { ok: false, error: `save ${up.status}` };
    const fieldsSeen = [...new Set(rows.map(x => x.field_key))].join(',');
    const off = await fetchImpl(`${supabaseUrl}/rest/v1/ghl_field_options?object_key=eq.${OBJECT_KEY}&field_key=in.(${fieldsSeen})&last_seen_at=lt.${encodeURIComponent(now)}&is_active=eq.true`, {
      method: 'PATCH', headers: { ...headers, Prefer: 'return=minimal' }, body: JSON.stringify({ is_active: false })
    });
    if (unknownFields.length) console.warn('FIELD OPTIONS | dropdowns nobody has wired up:', unknownFields.join(', '));
    console.log('FIELD OPTIONS | saved', rows.length);
    return { ok: off.ok, options: rows.length, unknown_fields: unknownFields, ...(off.ok ? {} : { error: `retire ${off.status}` }) };
  } catch (e) {
    console.error('FIELD OPTIONS |', e.message);
    return { ok: false, error: e.message };
  }
}
