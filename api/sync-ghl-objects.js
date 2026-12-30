/**
 * sync-ghl-objects.js — GHL Custom Object Webhook Receiver
 *
 * Receives webhook payloads from GHL when Vendor & Resources,
 * Educators & Mentors, or Educational Courses records are
 * created or updated. Upserts the data into matching Supabase tables.
 *
 * GHL sends the full record payload via inbound webhook when triggered
 * by a workflow. We parse the payload and write to the correct table
 * based on the object_type field included in the webhook body.
 *
 * Endpoint: POST /api/sync-ghl-objects
 *
 * Expected payload from GHL workflow:
 * {
 *   object_type: "vendor_resources" | "educators_mentors" | "educational_courses",
 *   ghl_record_id: string,
 *   ... all field values as top-level keys
 * }
 *
 * Environment variables required:
 *   SUPABASE_URL           — Supabase project URL
 *   SUPABASE_SERVICE_KEY   — Supabase service role key
 *
 * Lani V2 prompt rebuild (api/lib/lani-prompt.js) lives here as a mode rather
 * than its own api/ file:
 *   GET /api/sync-ghl-objects?mode=lani-rebuild[&dry=1]   (same CRON_SECRET gate)
 * It also runs after a successful nightly GET and after each successful POST
 * upsert. A rebuild failure is caught and logged; it never fails the sync.
 * Needs VAPI_API_KEY + LANI_V2_ASSISTANT_ID; writes to Vapi only when
 * LANI_PROMPT_WRITE is exactly "true".
 */

import { rebuildLaniPrompt } from './lib/lani-prompt.js';
import { generatePartnerReports } from './lib/partner-report.js';
import { generateFollowUps } from './lib/follow-up-run.js';
import { syncFieldOptions } from './lib/field-options.js';

// Never throws: a prompt rebuild problem must not fail a sync.
async function safeLaniRebuild(trigger, opts = {}) {
  try {
    return await rebuildLaniPrompt({ trigger, ...opts });
  } catch (e) {
    console.error('LANI PROMPT | rebuild threw | ' + trigger + ' | ' + e.message);
    return { ok: false, error: e.message };
  }
}

// Never throws: the monthly partner report must not fail the nightly sync.
async function safePartnerReports(trigger) {
  try {
    return await generatePartnerReports({ trigger });
  } catch (e) {
    console.error('PARTNER REPORT | threw | ' + trigger + ' | ' + e.message);
    return { ok: false, error: e.message };
  }
}

// Never throws: the daily follow-up run must not fail the nightly sync.
async function safeFollowUpRun(trigger) {
  try {
    return await generateFollowUps({ trigger });
  } catch (e) {
    console.error('FOLLOW-UP RUN | threw | ' + trigger + ' | ' + e.message);
    return { ok: false, error: e.message };
  }
}

export default async function handler(req, res) {
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;
  const GHL_API_KEY  = process.env.GHL_API_KEY;
  const GHL_LOC_ID   = process.env.GHL_LOCATION_ID || 'DNirEjy0ejVwbHsaBYrn';
  const CRON_SECRET  = process.env.CRON_SECRET;

  // GET — nightly event sync triggered by GitHub Actions or Vercel cron
  if (req.method === 'GET') {
    const authHeader = req.headers?.['authorization'] || '';
    if (CRON_SECRET && authHeader !== `Bearer ${CRON_SECRET}`) {
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }
    // Lani V2 prompt rebuild mode. ?dry=1 forces a dry run regardless of
    // LANI_PROMPT_WRITE.
    if (req.query?.mode === 'lani-rebuild') {
      const dry = req.query?.dry === '1' || req.query?.dry === 'true';
      const result = await safeLaniRebuild('manual', { dry });
      return res.status(200).json(result);
    }
    if (!SUPABASE_URL || !SUPABASE_KEY || !GHL_API_KEY) {
      return res.status(200).json({ ok: false, error: 'Missing env vars' });
    }
    try {
      const cvResp = await fetch(
        `https://services.leadconnectorhq.com/locations/${GHL_LOC_ID}/customValues`,
        {
          headers: {
            'Authorization': `Bearer ${GHL_API_KEY}`,
            'Version': '2021-07-28',
            'Accept': 'application/json'
          }
        }
      );
      if (!cvResp.ok) {
        const err = await cvResp.text();
        throw new Error(`GHL custom values fetch failed: ${err.slice(0, 200)}`);
      }
      const cvData = await cvResp.json();
      const customValues = cvData.customValues || cvData.customFields || [];
      console.log(`Fetched ${customValues.length} GHL custom values`);

      // Sync events from custom values
      const eventsResult = await syncEvents(customValues, SUPABASE_URL, SUPABASE_KEY);

      // Also bulk sync all four custom object types using correct GHL objects API
      const objectResults = {};
      const objectTypes = [
        { objectKey: 'custom_objects.vendor_resources',    type: 'vendor_resources' },
        { objectKey: 'custom_objects.educators_mentors',   type: 'educators_mentors' },
        { objectKey: 'custom_objects.educational_courses', type: 'educational_courses' },
        { objectKey: 'custom_objects.tools_resources',     type: 'tools_resources' }
      ];

      for (const obj of objectTypes) {
        try {
          let allRecords = [];
          let skip = 0;
          const limit = 100;

          // Paginate through all records using correct GHL objects search endpoint
          while (skip < 1000) {
            const searchResp = await fetch(
              `https://services.leadconnectorhq.com/objects/${obj.objectKey}/records/search`,
              {
                method: 'POST',
                headers: {
                  'Authorization': `Bearer ${GHL_API_KEY}`,
                  'Version': '2021-07-28',
                  'Content-Type': 'application/json',
                  'Accept': 'application/json'
                },
                body: JSON.stringify({
                  locationId: GHL_LOC_ID,
                  page: Math.floor(skip / limit) + 1,
                  pageLimit: limit
                })
              }
            );

            if (!searchResp.ok) {
              const errText = await searchResp.text();
              console.log(`${obj.type} fetch failed: ${searchResp.status} — ${errText.slice(0,100)}`);
              break;
            }

            const searchData = await searchResp.json();
            const records = searchData.data || searchData.records || [];
            allRecords = allRecords.concat(records);

            if (records.length < limit) break;
            skip += limit;
          }

          console.log(`${obj.type}: fetched ${allRecords.length} records`);

          // Diagnostic: log the UNION of real GHL property keys across the first
          // records (each record is sparse, so one is not enough). This surfaces
          // renamed or mangled keys — e.g. contractor_specility, or a _partner
          // multi-select whose underscores differ — so a field never silently
          // misses its column again. Compare these against the props.* keys mapped
          // below.
          const seenPropKeys = new Set();
          for (const r of allRecords.slice(0, 25)) {
            for (const k of Object.keys(r.properties || {})) seenPropKeys.add(k);
          }
          if (seenPropKeys.size) {
            console.log('SYNC PROPKEYS —', obj.type, ':', [...seenPropKeys].sort().join(', '));
          }

          // Process each record through the same upsert logic used by the POST handler
          let upserted = 0;
          for (const record of allRecords) {
            try {
              // Build a synthetic body matching what the POST handler expects
              const syntheticBody = {
                object_type: obj.type,
                ghl_record_id: record.id || '',
                ...record.properties
              };

              // Upsert directly to Supabase using same logic as POST handler
              const props = record.properties || {};
              const recId = record.id || '';
              const now2 = new Date().toISOString();
              const sbHeaders = {
                'Content-Type': 'application/json',
                'apikey': SUPABASE_KEY,
                'Authorization': `Bearer ${SUPABASE_KEY}`,
                'Prefer': 'resolution=merge-duplicates,return=minimal'
              };

              let upsertRow = null;
              let upsertTable = '';

              if (obj.type === 'vendor_resources') {
                upsertTable = 'ghl_vendor_resources';
                // GHL appends _partner to multi-select category field keys
                // e.g. deals_opportunities => deals__opportunities_partner
                // Boolean fields return as arrays e.g. ["true"] -- parseBool handles both
                upsertRow = {
                  ghl_record_id: recId,
                  company_name:        props.company_name || '',
                  company_phone:       props.company_phone || '',
                  company_email:       props.company_email || '',
                  company_website:     props.company_website || '',
                  company_address:     props.company_address || '',
                  company_city:        props.company_city || '',
                  company_state:       props.company_state || '',
                  company_postal_code: String(props.company_postal_code || ''),
                  business_description: props.business_description || '',
                  company_tagline:     props.company_tagline || '',
                  company_logo:        Array.isArray(props.company_logo) ? (props.company_logo[0]?.url || '') : (props.company_logo || ''),
                  // GHL misspells this key as contractor_specility (no second 'a')
                  // and stores an array; join to the text column.
                  contractor_speciality: parseArray(props.contractor_specility || props.contractor_speciality).join(', '),
                  other_vendor_services: props.other_vendor_services || '',
                  // Category fields -- GHL appends _partner to the key
                  deals_opportunities:  parseArray(props.deals__opportunities_partner || props.deals_opportunities),
                  funding_financial:    parseArray(props.funding__financial_partner   || props.funding_financial),
                  // Loan Product (partner): sub-dimension of mortgage_broker (tracker rows 84-86, 143).
                  loan_product:         parseArray(props.loan_product_partner || props.loan__product_partner || props.loan_product),
                  team_vendors:         parseArray(props.team__vendors_partner        || props.team_vendors),
                  attorney_subclass:    parseArray(props.attorney_subclass_partner || props.attorney__subclass_partner || props.attorney_subclass),
                  operations:           parseArray(props.operations_partner           || props.operations),
                  development_land:     parseArray(props.development__land_partner    || props.development_land),
                  education_tech_tools: parseArray(props.education_technology__tools_partner || props.education__tech__tools_partner || props.education_tech_tools),
                  // Social fields use social_profile_links_ prefix
                  social_facebook:  props.social_profile_links_facebook  || props.social_facebook  || '',
                  social_instagram: props.social_profile_links_instagram || props.social_instagram || '',
                  social_youtube:   props.social_profile_links_youtube   || props.social_youtube   || '',
                  social_linkedin:  props.social_profile_links_linkedin  || props.social_linkedin  || '',
                  promotion_graphics: Array.isArray(props.promotion_graphics) ? (props.promotion_graphics[0]?.url || '') : (props.promotion_graphics || ''),
                  member_promotions:  props.member_promotions || '',
                  // Boolean fields return as arrays ["true"] -- parseBool extracts correctly
                  enroll_vendor_match: parseBool(Array.isArray(props.enroll_vendor_match) ? props.enroll_vendor_match[0] : props.enroll_vendor_match),
                  // Approval Status (single-select) gates whether Lani may recommend this vendor
                  // (matching requires approval_status=Approved AND enroll_vendor_match=true).
                  // GHL option-field keys can carry a _partner suffix / double underscores (see
                  // fields above), so try the likely variants. CONFIRM the real key against the
                  // sync's logged GHL field names before trusting this in production.
                  approval_status: (() => {
                    const raw = props.approval_status_partner ?? props.approval__status_partner ?? props.approval_status;
                    const val = Array.isArray(raw) ? (raw[0] || null) : (raw || null);
                    if (val) return val;
                    // Transition default: a pre-migration vetted vendor (enroll_vendor_match=true)
                    // with no Approval Status set in GHL is treated as Approved, so the daily cron
                    // never nulls-out an existing live vendor. New records always carry a status from
                    // the workflow, so this only applies to records created before this change.
                    const em = parseBool(Array.isArray(props.enroll_vendor_match) ? props.enroll_vendor_match[0] : props.enroll_vendor_match);
                    return em ? 'Approved' : null;
                  })(),
                  // Vendor Assesment Approval (single-select: pending | approved | reject).
                  // Distinct from approval_status (the recommend gate): this is the vetting/
                  // assessment outcome; reject vendors are dropped from the weekly review list.
                  // The GHL display name is misspelled "Assesment" and GHL field keys are
                  // immutable, so the live key keeps that spelling (option fields carry a
                  // _partner suffix / mangled double underscores). Also try the corrected
                  // spelling in case the field was recreated. The SYNC PROPKEYS diag above
                  // logs the live key set, so the one that hits can be confirmed.
                  vendor_assessment_approval: parseSingleSelect(
                    props.vendor_assesment_approval_partner
                    ?? props.vendor__assesment__approval_partner
                    ?? props.vendor_assesment_approval
                    ?? props.vendor_assessment_approval_partner
                    ?? props.vendor__assessment__approval_partner
                    ?? props.vendor_assessment_approval
                  ),
                  affiliate_partner:   parseBool(Array.isArray(props.affiliate_partner)   ? props.affiliate_partner[0]   : props.affiliate_partner),
                  // GHL stores this under the full question text (confirmed via SYNC
                  // PROPKEYS 2026-12-10); the short keys never matched, so investor_types
                  // was empty on all vendors (root cause of item 866).
                  investor_types:      parseArray(props.which_types_of_investors_do_you_typically_work_with || props.investor_types || props.which_types_of_investors),
                  // 961: contractor/PM routing. The GHL multi-select keys are not
                  // created yet, so try the likely variants; the daily SYNC DIAG log
                  // prints the real prop keys to confirm. Empty until vendors tag.
                  // GHL appends _partner (single underscore) to object multi-select keys —
                  // e.g. Loan Product syncs as loan_product_partner — so the live keys are
                  // *_types_partner / will_not_serve_partner (confirmed field keys 961/975).
                  property_types:      parseArray(props.property_types_partner || props.property_types || props.property__types_partner || props.which_property_types),
                  project_types:       parseArray(props.project_types_partner || props.project_types || props.project__types_partner || props.which_project_types),
                  // 975: property-manager rental types + partner exclusions.
                  rental_types:        parseArray(props.rental_types_partner || props.rental_types || props.rental__types_partner || props.which_rental_types),
                  exclusions:          parseArray(props.will_not_serve_partner || props.will_not_serve || props.exclusions || props.service_exclusions),
                  // Area Serviced -> service_counties[] + serves_statewide/serves_national
                  ...mapAreaServiced(props.area_serviced_partner || props.area_serviced),
                  is_active: true,
                  synced_at: now2
                };
              } else if (obj.type === 'educators_mentors') {
                upsertTable = 'ghl_educators_mentors';
                // commercial_asset_types was omitted here entirely, so the daily
                // cron never wrote it even though the webhook path did. GHL
                // mangles multi-select keys with double underscores and a
                // _partner suffix (see the vendor block above), so the real key
                // may be commercial__asset__types_partner rather than the plain
                // name. Try the known variants; the diagnostic below prints the
                // actual key set when none of them hit, so it can be pinned.
                const educatorAssetTypes = parseArray(
                  props.commercial_asset_types
                  || props.commercial__asset__types_partner
                  || props.commercial_asset_types_partner
                );
                if (educatorAssetTypes.length === 0) {
                  console.log('SYNC DIAG — educator', (props.educators_name || props.name || recId),
                    'has no commercial_asset_types under known keys. prop keys:', Object.keys(props).join(','));
                }
                upsertRow = {
                  ghl_record_id: recId,
                  educators_name: props.educators_name || props.name || '',
                  educational_topics: parseArray(props.educational_topics),
                  educational_level: parseArray(props.educational_level),
                  commercial_asset_types: educatorAssetTypes,
                  educators_url: props.educators_url || '',
                  is_active: true,
                  synced_at: now2
                };
              } else if (obj.type === 'educational_courses') {
                upsertTable = 'ghl_educational_courses';
                upsertRow = {
                  ghl_record_id: recId,
                  // GHL stores course name in the 'educational_courses' field key
                  course_name: props.educational_courses || props.course_name || props.name || '',
                  // GHL stores topics in 'what_type_of_investing_are_you_most_interested_in'
                  educational_topics: parseArray(props.what_type_of_investing_are_you_most_interested_in || props.educational_topics),
                  educational_level: parseArray(props.educational_level),
                  // Same omission as educators — the cron never carried this.
                  commercial_asset_types: parseArray(
                    props.commercial_asset_types
                    || props.commercial__asset__types_partner
                    || props.commercial_asset_types_partner
                  ),
                  video_url: props.video_url || '',
                  education_url: props.education_url || '',
                  // GHL stores these as arrays e.g. ["true"] -- parseBool handles both
                  paid_education: parseBool(Array.isArray(props.paid_education) ? props.paid_education[0] : props.paid_education),
                  membership_required: parseBool(Array.isArray(props.membership_required) ? props.membership_required[0] : props.membership_required),
                  is_active: true,
                  synced_at: now2
                };
              } else if (obj.type === 'tools_resources') {
                upsertTable = 'ghl_tools_resources';
                upsertRow = {
                  ghl_record_id: recId,
                  resource_title: props.resource_title || props.name || '',
                  educational_topics: parseArray(props.educational_topics),
                  educational_level: parseArray(props.educational_level),
                  resource_url: props.resource_url || '',
                  resource_url_nonmember: props.resource_url_nonmember || '',
                  // GHL returns checkbox/boolean fields array-wrapped (e.g. ["true"]), same as
                  // the educators block above. Tools was reading them raw, so parseBool always
                  // saw an array and returned false -- every tool synced as neither paid nor
                  // membership-required (Chris, item 49). Unwrap the array like educators does.
                  membership_required: parseBool(Array.isArray(props.membership_required) ? props.membership_required[0] : props.membership_required),
                  paid_resource: parseBool(Array.isArray(props.paid_resource) ? props.paid_resource[0] : props.paid_resource),
                  is_active: true,
                  synced_at: now2
                };
              }

              if (upsertRow && upsertTable) {
                const upsertResp = await fetch(
                  `${SUPABASE_URL}/rest/v1/${upsertTable}?on_conflict=ghl_record_id`,
                  { method: 'POST', headers: sbHeaders, body: JSON.stringify(upsertRow) }
                );
                if (upsertResp.ok || upsertResp.status === 201) upserted++;
                else console.log(`${obj.type} upsert status: ${upsertResp.status}`);
              }
            } catch(e) {
              console.error(`${obj.type} record upsert error:`, e.message);
            }
          }

          objectResults[obj.type] = { fetched: allRecords.length, upserted };
        } catch(e) {
          console.error(`${obj.type} sync error:`, e.message);
          objectResults[obj.type] = { error: e.message };
        }
      }

      // Service choices on the Vendor Partner object, so a new one is never missed.
      const fieldOptions = await syncFieldOptions({ supabaseUrl: SUPABASE_URL, supabaseKey: SUPABASE_KEY, ghlKey: GHL_API_KEY, locationId: GHL_LOC_ID });

      // Nightly run finished: rebuild the Lani V2 prompt from the fresh data.
      const laniPrompt = await safeLaniRebuild('nightly');

      // On the 1st of the month (UTC), send the monthly per-partner referral
      // reports (item 869). Folded into this daily cron so we add no new cron
      // (Hobby cron cap). The partner contacts (company_email) were just
      // refreshed above, so ordering is correct. Inert until
      // GHL_PARTNER_REPORT_WEBHOOK_URL is set; never fails the sync.
      let partnerReport = null;
      if (new Date().getUTCDate() === 1) {
        partnerReport = await safePartnerReports('nightly');
      }

      // Every night: draft + queue post-call follow-ups whose touch day has arrived
      // (items 1086 / 900). Folded into this cron (Hobby cron cap). Inert until
      // GHL_FOLLOWUP_WEBHOOK_URL is set; never fails the sync.
      const followUps = await safeFollowUpRun('nightly');

      return res.status(200).json({
        ok: true,
        synced_at: new Date().toISOString(),
        events: eventsResult,
        objects: objectResults,
        field_options: fieldOptions,
        lani_prompt: { ok: laniPrompt.ok, status: laniPrompt.status || null, error: laniPrompt.error || null },
        partner_report: partnerReport,
        follow_ups: followUps
      });
    } catch (e) {
      console.error('Event sync GET error:', e.message);
      return res.status(200).json({ ok: false, error: e.message });
    }
  }

  // POST — GHL webhook receiver for individual object records
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return res.status(200).json({ ok: false, error: 'Supabase env vars missing' });
  }

  const body = req.body || {};

  // GHL workflow sends object_type to tell us which table to write to
  // This is a custom field we add to every GHL webhook action
  const objectType = body.object_type || '';
  const recordId = body.ghl_record_id || body.id || '';

  console.log('sync-ghl-objects received:', objectType, '| record:', recordId);

  if (!objectType || !recordId) {
    return res.status(200).json({
      ok: false,
      error: 'Missing object_type or ghl_record_id in payload',
      received_keys: Object.keys(body).join(', ')
    });
  }

  const supabaseHeaders = {
    'Content-Type': 'application/json',
    'apikey': SUPABASE_KEY,
    'Authorization': `Bearer ${SUPABASE_KEY}`,
    'Prefer': 'resolution=merge-duplicates,return=minimal'
  };

  const now = new Date().toISOString();

  try {

    // ============================================================
    // EDUCATORS & MENTORS
    // ============================================================
    if (objectType === 'educators_mentors') {
      const row = {
        ghl_record_id:          recordId,
        educators_name:         body.educators_name || body.name || '',
        educational_topics:     parseArray(body.educational_topics),
        educational_level:      parseArray(body.educational_level),
        educators_url:          body.educators_url || body.educatorsUrl || '',
        commercial_asset_types: parseArray(body.commercial_asset_types),
        is_active:              true,
        ghl_created_at:         body.created_at || null,
        ghl_updated_at:         body.updated_at || null,
        synced_at:              now
      };

      if (!row.educators_name) {
        return res.status(200).json({ ok: false, error: 'educators_name is required' });
      }

      const resp = await fetch(`${SUPABASE_URL}/rest/v1/ghl_educators_mentors`, {
        method: 'POST',
        headers: supabaseHeaders,
        body: JSON.stringify(row)
      });

      const status = resp.status;
      if (resp.ok) await safeLaniRebuild('webhook:' + objectType);
      console.log('Educator upsert status:', status, '| name:', row.educators_name);
      return res.status(200).json({ ok: true, table: 'ghl_educators_mentors', name: row.educators_name, status });
    }

    // ============================================================
    // EDUCATIONAL COURSES
    // ============================================================
    if (objectType === 'educational_courses') {
      const row = {
        ghl_record_id:          recordId,
        course_name:            body.educational_courses || body.course_name || body.name || '',
        educational_topics:     parseArray(body.what_type_of_investing_are_you_most_interested_in || body.educational_topics),
        commercial_asset_types: parseArray(body.commercial_asset_types),
        educational_level:      parseArray(body.educational_level),
        video_url:              body.video_url || body.videoUrl || '',
        education_url:          body.education_url || body.educationUrl || '',
        paid_education:         parseBool(Array.isArray(body.paid_education) ? body.paid_education[0] : body.paid_education),
        membership_required:    parseBool(Array.isArray(body.membership_required) ? body.membership_required[0] : body.membership_required),
        is_active:              true,
        ghl_created_at:         body.created_at || null,
        ghl_updated_at:         body.updated_at || null,
        synced_at:              now
      };

      if (!row.course_name) {
        return res.status(200).json({ ok: false, error: 'course_name is required' });
      }

      const resp = await fetch(`${SUPABASE_URL}/rest/v1/ghl_educational_courses`, {
        method: 'POST',
        headers: supabaseHeaders,
        body: JSON.stringify(row)
      });

      const status = resp.status;
      if (resp.ok) await safeLaniRebuild('webhook:' + objectType);
      console.log('Course upsert status:', status, '| name:', row.course_name);
      return res.status(200).json({ ok: true, table: 'ghl_educational_courses', name: row.course_name, status });
    }

    // ============================================================
    // VENDOR RESOURCES
    // ============================================================
    if (objectType === 'vendor_resources') {
      const row = {
        ghl_record_id:          recordId,
        company_name:           body.company_name || body.name || '',
        company_phone:          body.company_phone || '',
        company_email:          body.company_email || '',
        business_description:   body.business_description || '',
        company_tagline:        body.company_tagline || '',
        company_website:        body.company_website || '',
        company_address:        body.company_address || '',
        company_city:           body.company_city || '',
        company_state:          body.company_state || '',
        company_postal_code:    body.company_postal_code || '',
        company_logo:           body.company_logo || '',
        contractor_speciality:  parseArray(body.contractor_specility || body.contractor_speciality).join(', '),
        other_vendor_services:  body.other_vendor_services || '',
        // GHL appends _partner to multi-select category field keys in webhook payloads too
        deals_opportunities:    parseArray(body.deals__opportunities_partner || body.deals_opportunities),
        funding_financial:      parseArray(body.funding__financial_partner   || body.funding_financial),
        loan_product:           parseArray(body.loan_product_partner || body.loan__product_partner || body.loan_product),
        team_vendors:           parseArray(body.team__vendors_partner        || body.team_vendors),
        attorney_subclass:      parseArray(body.attorney_subclass_partner || body.attorney__subclass_partner || body.attorney_subclass),
        operations:             parseArray(body.operations_partner           || body.operations),
        development_land:       parseArray(body.development__land_partner    || body.development_land),
        education_tech_tools:   parseArray(body.education_technology__tools_partner || body.education__tech__tools_partner || body.education_tech_tools),
        other_contractor:       parseArray(body.other_contractor),
        social_facebook:        body.social_profile_links_facebook  || body.social_facebook  || '',
        social_instagram:       body.social_profile_links_instagram || body.social_instagram || '',
        social_youtube:         body.social_profile_links_youtube   || body.social_youtube   || '',
        social_linkedin:        body.social_profile_links_linkedin  || body.social_linkedin  || '',
        promotion_graphics:     body.promotion_graphics || '',
        member_promotions:      body.member_promotions || '',
        enroll_vendor_match:    parseBool(Array.isArray(body.enroll_vendor_match) ? body.enroll_vendor_match[0] : body.enroll_vendor_match),
        // Approval Status gate — see note in the daily-sync mapper. Confirm the real GHL key.
        approval_status:        (() => {
          const raw = body.approval_status_partner ?? body.approval__status_partner ?? body.approval_status;
          const val = Array.isArray(raw) ? (raw[0] || null) : (raw || null);
          if (val) return val;
          // Transition default — see note in the daily-sync mapper above.
          const em = parseBool(Array.isArray(body.enroll_vendor_match) ? body.enroll_vendor_match[0] : body.enroll_vendor_match);
          return em ? 'Approved' : null;
        })(),
        // Vendor Assesment Approval (single-select: pending | approved | reject) — see the
        // note in the daily-sync mapper above. Misspelled, immutable GHL key; map across the
        // spelling / _partner / double-underscore variants.
        vendor_assessment_approval: parseSingleSelect(
          body.vendor_assesment_approval_partner
          ?? body.vendor__assesment__approval_partner
          ?? body.vendor_assesment_approval
          ?? body.vendor_assessment_approval_partner
          ?? body.vendor__assessment__approval_partner
          ?? body.vendor_assessment_approval
        ),
        investor_types:         parseArray(body.which_types_of_investors_do_you_typically_work_with || body.investor_types || body.which_types_of_investors),
        // 961: contractor/PM routing (same key uncertainty as the nightly path).
        // GHL appends _partner (single underscore) to object multi-select keys (961/975).
        property_types:         parseArray(body.property_types_partner || body.property_types || body.property__types_partner || body.which_property_types),
        project_types:          parseArray(body.project_types_partner || body.project_types || body.project__types_partner || body.which_project_types),
        // 975: property-manager rental types + partner exclusions.
        rental_types:           parseArray(body.rental_types_partner || body.rental_types || body.rental__types_partner || body.which_rental_types),
        exclusions:             parseArray(body.will_not_serve_partner || body.will_not_serve || body.exclusions || body.service_exclusions),
        affiliate_partner:      parseBool(Array.isArray(body.affiliate_partner) ? body.affiliate_partner[0] : body.affiliate_partner),
        // Area Serviced -> service_counties[] + serves_statewide/serves_national
        ...mapAreaServiced(body.area_serviced_partner || body.area_serviced),
        is_active:              true,
        ghl_created_at:         body.created_at || null,
        ghl_updated_at:         body.updated_at || null,
        synced_at:              now
      };

      if (!row.company_name) {
        return res.status(200).json({ ok: false, error: 'company_name is required' });
      }

      const resp = await fetch(`${SUPABASE_URL}/rest/v1/ghl_vendor_resources`, {
        method: 'POST',
        headers: supabaseHeaders,
        body: JSON.stringify(row)
      });

      const status = resp.status;
      if (resp.ok) await safeLaniRebuild('webhook:' + objectType);
      console.log('Vendor upsert status:', status, '| name:', row.company_name);
      return res.status(200).json({ ok: true, table: 'ghl_vendor_resources', name: row.company_name, status });
    }

    // ============================================================
    // TOOLS & RESOURCES
    // Mirrors the nightly mapper so a tool change does not wait for the
    // nightly run. Booleans arrive array-wrapped (["true"]), unwrapped the same
    // way the courses branch does.
    // ============================================================
    if (objectType === 'tools_resources') {
      const row = {
        ghl_record_id:          recordId,
        resource_title:         body.resource_title || body.name || '',
        educational_topics:     parseArray(body.educational_topics),
        educational_level:      parseArray(body.educational_level),
        resource_url:           body.resource_url || '',
        resource_url_nonmember: body.resource_url_nonmember || '',
        membership_required:    parseBool(Array.isArray(body.membership_required) ? body.membership_required[0] : body.membership_required),
        paid_resource:          parseBool(Array.isArray(body.paid_resource) ? body.paid_resource[0] : body.paid_resource),
        is_active:              true,
        ghl_created_at:         body.created_at || null,
        synced_at:              now
      };

      if (!row.resource_title) {
        return res.status(200).json({ ok: false, error: 'resource_title is required' });
      }

      // on_conflict so an update to an existing tool merges instead of 409ing.
      const resp = await fetch(`${SUPABASE_URL}/rest/v1/ghl_tools_resources?on_conflict=ghl_record_id`, {
        method: 'POST',
        headers: supabaseHeaders,
        body: JSON.stringify(row)
      });

      const status = resp.status;
      if (resp.ok) await safeLaniRebuild('webhook:' + objectType);
      console.log('Tool upsert status:', status, '| name:', row.resource_title);
      return res.status(200).json({ ok: true, table: 'ghl_tools_resources', name: row.resource_title, status });
    }

    // Unknown object type
    return res.status(200).json({
      ok: false,
      error: `Unknown object_type: ${objectType}. Expected: vendor_resources, educators_mentors, educational_courses, or tools_resources`
    });

  } catch(e) {
    console.error('sync-ghl-objects error:', e.message);
    return res.status(200).json({ ok: false, error: e.message });
  }
}

// Helper: parse array values from GHL webhook
// GHL may send arrays as comma-separated strings or actual arrays
function parseArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    return value.split(',').map(s => s.trim()).filter(Boolean);
  }
  return [];
}

// Helper: extract a single-select / single-value GHL field.
// Option fields may arrive array-wrapped (["approved"]) or as a plain string.
// Returns the trimmed value verbatim (no case changes, to stay faithful to GHL),
// or null when absent/empty.
function parseSingleSelect(value) {
  if (value == null) return null;
  if (Array.isArray(value)) {
    const first = value.find(v => v != null && String(v).trim() !== '');
    return first != null ? String(first).trim() : null;
  }
  const s = String(value).trim();
  return s === '' ? null : s;
}

// Helper: parse boolean values from GHL webhook
// GHL may send booleans as true/false, "true"/"false", or "True"/"False"
function parseBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    return value.toLowerCase() === 'true';
  }
  return false;
}

// Helper: map the GHL "Area Serviced" multi-select
// (custom_objects.vendor_resources.area_serviced) onto the geo columns. Its values are
// the 29 Utah counties as "<name>_county" plus two sentinels: serves_all_of_utah and
// serves_nationwide. GHL may append _partner to the key like the other multi-selects, so
// callers pass whichever variant hit. Returns { service_counties, serves_statewide,
// serves_national } to spread straight into the vendor row.
function mapAreaServiced(rawArray) {
  const vals = parseArray(rawArray).map(v => String(v).trim().toLowerCase()).filter(Boolean);
  return {
    service_counties: vals.filter(v => v.endsWith('_county')),
    serves_statewide: vals.includes('serves_all_of_utah'),
    serves_national:  vals.includes('serves_nationwide')
  };
}

// ============================================================
// EVENT SYNC — pulls GHL custom value event slots (1-9)
// Auto-detects strategies from event title + subtitle
// ============================================================

const STRATEGY_KEYWORDS = {
  fix_and_flip:       ['fix and flip', 'fix & flip', 'flip', 'rehab', 'renovation', 'arv', 'after repair'],
  wholesale:          ['wholesale', 'wholesal', 'motivated seller', 'direct mail', 'deal finding', 'off-market', 'assignment'],
  buy_and_hold:       ['buy and hold', 'rental', 'landlord', 'tenant', 'cash flow', 'passive income', 'buy & hold'],
  brrrr:              ['brrrr', 'refinance', 'refi', 'cash out'],
  short_term_rental:  ['short term', 'str', 'airbnb', 'vrbo', 'vacation rental', 'short-term'],
  creative_financing: ['creative financing', 'seller finance', 'subject to', 'sub-to', 'wrap', 'owner finance', 'private money', 'note', 'creative'],
  development:        ['development', 'ground up', 'new construction', 'entitlement', 'townhome', 'subdivision', 'build'],
  multi_family:       ['multi', 'multifamily', 'multi-family', 'apartment', 'duplex', 'triplex', 'fourplex', 'syndication'],
  commercial:         ['commercial', 'industrial', 'office', 'retail', 'self storage', 'storage', 'hotel', 'hospitality'],
  raising_capital:    ['private money', 'raising capital', 'raise capital', 'investor', 'fund', 'equity', 'capital'],
  notes_lending:      ['note', 'lending', 'hard money', 'lender', 'loan'],
  house_hacking:      ['house hack', 'house hacking'],
  land:               ['land', 'lot', 'raw land', 'farm'],
  out_of_state:       ['out of state', 'remote', 'nationwide', 'national'],
  tax_deeds_liens:    ['tax deed', 'tax lien', 'tax sale'],
};

const EVENT_TYPE_KEYWORDS = {
  main:       ['main meeting', 'main monthly', 'monthly meeting'],
  mid_day:    ['mid-day', 'midday', 'mid day', 'lunch'],
  wreia:      ['wreia', "women's real estate", 'women'],
  virtual:    ['virtual', 'online', 'zoom', 'webinar'],
  latino:     ['latino', 'latina', 'hispanic', 'español', 'spanish'],
  true_wealth:['true wealth', 't.r.u.e', 'true'],
  meetup:     ['meetup', 'networking', 'social', 'hike', 'brunch'],
  commercial: ['commercial club', 'commercial'],
  workshop:   ['workshop', 'lab', 'walkthrough', 'onsite', 'on-site'],
};

function detectStrategies(title, subtitle) {
  const text = ((title || '') + ' ' + (subtitle || '')).toLowerCase();
  const matched = [];
  for (const [strategy, keywords] of Object.entries(STRATEGY_KEYWORDS)) {
    if (keywords.some(kw => text.includes(kw))) {
      matched.push(strategy);
    }
  }
  // Default to general if nothing matched
  if (matched.length === 0) matched.push('general');
  return matched;
}

function detectEventType(title, subtitle) {
  const text = ((title || '') + ' ' + (subtitle || '')).toLowerCase();
  for (const [type, keywords] of Object.entries(EVENT_TYPE_KEYWORDS)) {
    if (keywords.some(kw => text.includes(kw))) return type;
  }
  return 'main';
}

async function syncEvents(customValues, supabaseUrl, supabaseKey) {
  const headers = {
    'Content-Type': 'application/json',
    'apikey': supabaseKey,
    'Authorization': `Bearer ${supabaseKey}`,
    'Prefer': 'resolution=merge-duplicates,return=minimal'
  };

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const events = [];

  for (let slot = 1; slot <= 9; slot++) {
    const slotKey = `${slot} Mtg`;
    const cv  = (name) => customValues.find(v => v.name === `${slotKey} ${name}`)?.value || '';
    const cvn = (name) => customValues.find(v => v.name === `${slotKey} ${name}`)?.value || null;

    const title    = cv('Title');
    const desc1    = cvn('Desc');
    const desc2    = cvn('Desc 2');
    // Clean malformed dates like "2026- 06- 17 06:30 PM" and normalize for parsing
    const rawDate2  = cv('Date 2');
    const date2     = rawDate2.replace(/\s*-\s*/g, '-').replace(/\s+/g, ' ').trim();
    const location           = cv('Location Name');
    const locationAddressRaw = cv('Location Address');
    // Some slots have a URL mistakenly entered in Location Address (e.g. survey or Zoom links)
    // Filter those out so a URL never ends up in spoken event_location text
    const locationAddress = /^https?:\/\//i.test(locationAddressRaw.trim()) ? '' : locationAddressRaw;
    const times    = cv('Times') || cv('Time');
    const subtitle = cv('Subtitle');
    const speaker  = cv('Speaker Bio 1');
    // Slot 6 uses "Free- Event" (extra dash) instead of "Free Event" — handle both
    const link     = cv('Page Redirect (Free Event)') || cv('Page Redirect (Free- Event)') || cv('Registration Link') || cv('Link');

    if (!title || !date2) continue;

    // Parse date — GHL format is "2026-07-14 11:30 AM"
    // Convert to ISO-compatible format: replace space before time with T
    const dateForParsing = date2.slice(0, 10); // just YYYY-MM-DD is enough
    const eventDate = new Date(dateForParsing + 'T00:00:00');
    if (isNaN(eventDate.getTime())) {
      console.log(`Slot ${slot} — skipped, invalid date: "${date2}"`);
      continue;
    }

    const strategies = detectStrategies(title, subtitle);
    const eventType  = detectEventType(title, subtitle);

    // Extract speaker name from bio (first sentence or up to first period)
    const speakerName = speaker
      ? speaker.split(/[.!?]/)[0].replace(/^(featuring|with|speaker:|presented by)/i, '').trim()
      : '';

    events.push({
      slot,
      event_title:        title,
      event_subtitle:     subtitle,
      event_description:  desc1,
      event_description_2: desc2,
      event_date:         dateForParsing,
      event_time:         times,
      event_location:     locationAddress ? `${location}, ${locationAddress}` : location,
      speaker_name:       speakerName,
      speaker_bio:        speaker,
      registration_url:   link,
      strategies,
      event_type:         eventType,
      is_active:          eventDate >= today,
      ghl_slot_key:       `slot_${slot}`,
      synced_at:          new Date().toISOString()
    });
  }

  if (events.length === 0) {
    console.log('No events to sync');
    return { synced: 0, active: 0 };
  }

  const resp = await fetch(
    `${supabaseUrl}/rest/v1/ghl_upcoming_events?on_conflict=ghl_slot_key`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(events)
    }
  );

  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`Event sync failed: ${err}`);
  }

  const active = events.filter(e => e.is_active).length;
  console.log(`Events synced: ${events.length} total, ${active} upcoming`);
  return { synced: events.length, active };
}

// ============================================================
// GET handler — called by Vercel cron and GitHub Actions nightly
// Fetches GHL custom values and syncs event slots to Supabase
// ============================================================

// Export for use in the main sync handler
if (typeof module !== 'undefined') {
  module.exports = { syncEvents };
}