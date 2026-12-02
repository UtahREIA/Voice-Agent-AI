/**
 * partner-report.js — Monthly per-partner referral report (item 869)
 *
 * Chris's decision (2026-12-01): on the 1st of each month, email each referral
 * partner a report of ONLY their own referrals — how many this period, the
 * dates, the kind of help asked for, and a running all-time total. Caller detail
 * is limited to what the partner already received in the referral notice (first
 * name + need). Partners who cannot be paid per referral still get the report;
 * it just carries no billing line.
 *
 * This module aggregates the prior month from `vendor_referrals` per partner,
 * composes a report body, and POSTs one payload per partner to
 * GHL_PARTNER_REPORT_WEBHOOK_URL, which a GHL workflow turns into an email to the
 * partner's contact. It is INERT until that env var is set (composes and logs,
 * sends nothing), so deploying it cannot email anyone before ops wires the
 * workflow. Idempotent per (partner, month) via the partner_report_sends table,
 * so a re-run never double-emails. Delivery is email-only per Chris, so partners
 * with no company_email on their GHL vendor record are skipped until one is added.
 *
 * Trigger: called from sync-ghl-objects.js on the 1st (UTC) to stay within the
 * Hobby 2-cron cap, and directly via GET /api/partner-referral-report for manual
 * runs and dry-runs.
 */

const MONTHS = ['January','February','March','April','May','June','July',
  'August','September','October','November','December'];

const last10 = (v) => (v || '').replace(/\D/g, '').slice(-10);

// "money_lender_private__hard_money" -> "Money Lender Private Hard Money"
function prettyCategory(v) {
  const s = String(v || '').replace(/__/g, ' ').replace(/_/g, ' ').trim();
  if (!s) return 'a referral';
  return s.replace(/\b\w/g, c => c.toUpperCase());
}

function firstName(v) {
  const n = String(v || '').trim().split(/\s+/)[0];
  return (!n || n.includes('<') || /unknown/i.test(n)) ? 'A caller' : n;
}

function fmtDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return MONTHS[d.getUTCMonth()].slice(0, 3) + ' ' + d.getUTCDate();
}

// Resolve the reporting month. Default = the previous calendar month (UTC).
// Accepts an explicit 'YYYY-MM' override.
function resolvePeriod(period) {
  let y, m; // m is 0-based
  if (period && /^\d{4}-\d{2}$/.test(period)) {
    y = parseInt(period.slice(0, 4), 10);
    m = parseInt(period.slice(5, 7), 10) - 1;
  } else {
    const now = new Date();
    y = now.getUTCFullYear();
    m = now.getUTCMonth() - 1; // previous month
    if (m < 0) { m = 11; y -= 1; }
  }
  const start = new Date(Date.UTC(y, m, 1));
  const end = new Date(Date.UTC(y, m + 1, 1));
  const key = `${y}-${String(m + 1).padStart(2, '0')}`;
  const label = `${MONTHS[m]} ${y}`;
  return { key, label, startISO: start.toISOString(), endISO: end.toISOString() };
}

/**
 * @param {object} opts
 * @param {string} [opts.period]  'YYYY-MM' reporting month (default: previous month)
 * @param {boolean} [opts.dry]    compose only, write/send nothing
 * @param {boolean} [opts.force]  resend even if already logged for this month
 * @param {string} [opts.trigger] label for logs
 */
export async function generatePartnerReports(opts = {}) {
  const dry = !!opts.dry;
  const force = !!opts.force;
  const trigger = opts.trigger || 'manual';

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;
  const WEBHOOK_URL = process.env.GHL_PARTNER_REPORT_WEBHOOK_URL || '';

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return { ok: false, error: 'Supabase not configured' };
  }

  const { key: period, label: periodLabel, startISO, endISO } = resolvePeriod(opts.period);
  const sb = {
    'Content-Type': 'application/json',
    'apikey': SUPABASE_KEY,
    'Authorization': `Bearer ${SUPABASE_KEY}`
  };
  const inert = !WEBHOOK_URL; // nothing to POST to yet

  // 1) Referrals in the reporting month (TESTING excluded; it is excluded on
  //    write too, this is a double-guard).
  const monthUrl = `${SUPABASE_URL}/rest/v1/vendor_referrals`
    + `?select=vendor_ghl_record_id,vendor_company_name,vendor_category,caller_name,created_at,referral_delivered_at,billable`
    + `&created_at=gte.${encodeURIComponent(startISO)}&created_at=lt.${encodeURIComponent(endISO)}`
    + `&vendor_company_name=not.ilike.${encodeURIComponent('*testing*')}`
    + `&order=created_at.asc&limit=100000`;
  const monthRows = await fetch(monthUrl, { headers: sb }).then(r => r.json()).catch(() => []);
  if (!Array.isArray(monthRows)) {
    return { ok: false, error: 'Unexpected vendor_referrals response', detail: monthRows };
  }

  // 2) All-time running totals per partner (small table; count in JS).
  const allRows = await fetch(
    `${SUPABASE_URL}/rest/v1/vendor_referrals?select=vendor_ghl_record_id&vendor_company_name=not.ilike.${encodeURIComponent('*testing*')}&limit=100000`,
    { headers: sb }
  ).then(r => r.json()).catch(() => []);
  const runningTotal = new Map();
  if (Array.isArray(allRows)) {
    for (const r of allRows) {
      const k = r.vendor_ghl_record_id;
      if (k) runningTotal.set(k, (runningTotal.get(k) || 0) + 1);
    }
  }

  // 3) Enrolled partner contacts (company_email is the recipient).
  const vendors = await fetch(
    `${SUPABASE_URL}/rest/v1/ghl_vendor_resources?select=ghl_record_id,company_name,company_email&enroll_vendor_match=eq.true&is_active=eq.true&limit=100000`,
    { headers: sb }
  ).then(r => r.json()).catch(() => []);
  const vendorById = new Map();
  if (Array.isArray(vendors)) for (const v of vendors) if (v.ghl_record_id) vendorById.set(v.ghl_record_id, v);

  // Group this month's referrals by partner.
  const byPartner = new Map();
  for (const r of monthRows) {
    const k = r.vendor_ghl_record_id;
    if (!k) continue;
    if (!byPartner.has(k)) byPartner.set(k, []);
    byPartner.get(k).push(r);
  }

  const summary = {
    ok: true, trigger, period, period_label: periodLabel,
    inert, dry,
    partners_with_referrals: byPartner.size,
    emailed: 0, skipped_no_email: 0, skipped_already_sent: 0, errors: 0,
    details: []
  };

  for (const [recordId, refs] of byPartner) {
    const vendor = vendorById.get(recordId);
    const companyName = vendor?.company_name || refs[0].vendor_company_name || 'Partner';
    const email = (vendor?.company_email || '').trim();

    if (!email) {
      summary.skipped_no_email++;
      summary.details.push({ company: companyName, record_id: recordId, status: 'skipped_no_email', count: refs.length });
      continue;
    }

    // Idempotency: already sent for this month?
    if (!force && !dry) {
      const sent = await fetch(
        `${SUPABASE_URL}/rest/v1/partner_report_sends?vendor_ghl_record_id=eq.${encodeURIComponent(recordId)}&period=eq.${period}&select=id&limit=1`,
        { headers: sb }
      ).then(r => r.json()).catch(() => []);
      if (Array.isArray(sent) && sent.length) {
        summary.skipped_already_sent++;
        summary.details.push({ company: companyName, record_id: recordId, status: 'already_sent', count: refs.length });
        continue;
      }
    }

    const billableCount = refs.filter(r => r.billable).length;
    const total = runningTotal.get(recordId) || refs.length;

    // Compose the report body (plain text; the GHL email workflow wraps it with
    // branding). No em dashes, no URLs — brand rules.
    const lines = refs.map(r => {
      const d = fmtDate(r.referral_delivered_at || r.created_at);
      return `  ${d ? d + ': ' : ''}${firstName(r.caller_name)}, looking for ${prettyCategory(r.vendor_category)}`;
    });
    const reportBody =
      `Here is your Utah REIA referral summary for ${periodLabel}.\n\n` +
      `Referrals this month: ${refs.length}\n` +
      `Referrals all time: ${total}\n` +
      (billableCount ? `Billable this month: ${billableCount}\n` : '') +
      `\nThis month's referrals:\n` +
      lines.join('\n') +
      `\n\nThank you for partnering with Utah REIA.`;

    const payload = {
      partner_company_name: companyName,
      partner_email: email,
      vendor_ghl_record_id: recordId,
      period,
      period_label: periodLabel,
      referral_count: refs.length,
      running_total: total,
      billable_count: billableCount,
      report_body: reportBody,
      generated_at: new Date().toISOString()
    };

    if (dry) {
      summary.emailed++; // would email
      summary.details.push({ company: companyName, record_id: recordId, status: 'dry_would_send', count: refs.length, email });
      continue;
    }

    if (inert) {
      summary.details.push({ company: companyName, record_id: recordId, status: 'inert_no_webhook', count: refs.length });
      continue;
    }

    try {
      const resp = await fetch(WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!resp.ok) {
        summary.errors++;
        summary.details.push({ company: companyName, record_id: recordId, status: 'webhook_error', http: resp.status });
        continue;
      }
      // Record the send so a re-run this month is a no-op.
      await fetch(`${SUPABASE_URL}/rest/v1/partner_report_sends`, {
        method: 'POST',
        headers: { ...sb, 'Prefer': 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ vendor_ghl_record_id: recordId, period, partner_email: email, referral_count: refs.length })
      }).catch(() => {});
      summary.emailed++;
      summary.details.push({ company: companyName, record_id: recordId, status: 'sent', count: refs.length, email });
    } catch (e) {
      summary.errors++;
      summary.details.push({ company: companyName, record_id: recordId, status: 'exception', error: e.message });
    }
  }

  console.log('partner-report —', trigger, '| period:', period,
    '| with_referrals:', summary.partners_with_referrals,
    '| emailed:', summary.emailed, '| no_email:', summary.skipped_no_email,
    '| already_sent:', summary.skipped_already_sent, '| errors:', summary.errors,
    inert ? '| INERT (no webhook url)' : '', dry ? '| DRY' : '');

  return summary;
}
