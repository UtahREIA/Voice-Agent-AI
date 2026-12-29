/**
 * follow-up-run.js — Daily post-call follow-up send job (items 1086 / 900)
 *
 * Thin HTTP wrapper over api/lib/follow-up-run.js for manual runs and dry-runs. The
 * scheduled nightly run is triggered from sync-ghl-objects.js (keeps us within the
 * Hobby 2-cron cap), so this endpoint needs no cron of its own.
 *
 * Usage:
 *   preview (writes/sends nothing):  GET /api/follow-up-run?dry=true
 *   scan a wider window:             GET /api/follow-up-run?dry=true&days=120
 *   run now (queues + posts):        GET /api/follow-up-run
 *
 * Non-dry is gated by CRON_SECRET when that env var is set: pass
 * Authorization: Bearer <CRON_SECRET>. Dry-runs are always allowed. The run is also
 * inert until GHL_FOLLOWUP_WEBHOOK_URL is set (it drafts and queues, posts nothing).
 * Env: SUPABASE_URL, SUPABASE_SERVICE_KEY (or SUPABASE_KEY), GHL_FOLLOWUP_WEBHOOK_URL,
 *      FOLLOWUP_AUTOSEND, CRON_SECRET (optional gate).
 */

import { generateFollowUps } from './lib/follow-up-run.js';

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Use GET' });
  }

  const dry = String(req.query?.dry) === 'true';
  const days = req.query?.days != null ? Number(req.query.days) : undefined;
  const limit = req.query?.limit != null ? Number(req.query.limit) : undefined;

  // Real runs are gated by CRON_SECRET when configured. Dry-runs are open.
  const CRON_SECRET = process.env.CRON_SECRET;
  if (!dry && CRON_SECRET) {
    const auth = req.headers?.authorization || '';
    if (auth !== `Bearer ${CRON_SECRET}`) {
      return res.status(401).json({ ok: false, error: 'Unauthorized (set Authorization: Bearer <CRON_SECRET>, or use ?dry=true)' });
    }
  }

  try {
    const result = await generateFollowUps({ dry, days, limit, trigger: 'manual' });
    return res.status(200).json(result);
  } catch (e) {
    console.error('follow-up-run error:', e.message);
    return res.status(200).json({ ok: false, error: e.message });
  }
}
