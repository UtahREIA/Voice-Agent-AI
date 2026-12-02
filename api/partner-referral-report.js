/**
 * partner-referral-report.js — Monthly per-partner referral report (item 869)
 *
 * Thin HTTP wrapper over api/lib/partner-report.js for manual runs, dry-runs, and
 * backfilling a specific month. The scheduled monthly run is triggered from
 * sync-ghl-objects.js on the 1st (UTC), so this endpoint needs no cron of its own
 * (keeps us within the Hobby 2-cron cap).
 *
 * Usage:
 *   preview (sends nothing):  GET /api/partner-referral-report?dry=true
 *   a specific month:         GET /api/partner-referral-report?period=2026-11&dry=true
 *   send now:                 GET /api/partner-referral-report            (prev month)
 *   resend this month:        GET /api/partner-referral-report?force=true
 *
 * Non-dry (real send) is gated by CRON_SECRET when that env var is set: pass
 * Authorization: Bearer <CRON_SECRET>. Dry-runs are always allowed. Sending is
 * also inert until GHL_PARTNER_REPORT_WEBHOOK_URL is set.
 * Env: SUPABASE_URL, SUPABASE_SERVICE_KEY (or SUPABASE_KEY),
 *      GHL_PARTNER_REPORT_WEBHOOK_URL, CRON_SECRET (optional gate).
 */

import { generatePartnerReports } from './lib/partner-report.js';

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Use GET' });
  }

  const dry = String(req.query?.dry) === 'true';
  const force = String(req.query?.force) === 'true';
  const period = typeof req.query?.period === 'string' ? req.query.period : undefined;

  // Real sends are gated by CRON_SECRET when configured. Dry-runs are open.
  const CRON_SECRET = process.env.CRON_SECRET;
  if (!dry && CRON_SECRET) {
    const auth = req.headers?.authorization || '';
    if (auth !== `Bearer ${CRON_SECRET}`) {
      return res.status(401).json({ ok: false, error: 'Unauthorized (set Authorization: Bearer <CRON_SECRET>, or use ?dry=true)' });
    }
  }

  try {
    const result = await generatePartnerReports({ period, dry, force, trigger: 'manual' });
    return res.status(200).json(result);
  } catch (e) {
    console.error('partner-referral-report error:', e.message);
    return res.status(200).json({ ok: false, error: e.message });
  }
}
