/**
 * backfill-call-identity.js — Link Lani calls to their GHL contact (item 870)
 *
 * WHY: ghl-sync.js stamps contact_id + ghl_contact_id on a call at write time,
 * but only when the caller is already in the contacts mirror. A brand-new caller
 * is NOT: GHL creates their contact ~30s after the call, and the ghl-webhook
 * pipeline then upserts that contact (with ghl_contact_id) into the Supabase
 * contacts mirror. This nightly job closes that gap — it links every
 * voice_agent_calls row that still has a null ghl_contact_id to the contact the
 * mirror now holds, matched by the last 10 digits of the phone.
 *
 * SAFE / ADDITIVE: it only fills rows where ghl_contact_id IS NULL, and only
 * fills contact_id when that is also null. It never overwrites an existing link
 * and never deletes anything. Re-running is a no-op on already-linked rows, so
 * it is fully idempotent.
 *
 * SCHEDULE: runs daily at 04:00 (vercel.json), AFTER sync-ghl-objects (03:00)
 * and the real-time ghl-webhook pipeline have refreshed the contacts mirror.
 *
 * Usage:
 *   cron / manual:  GET /api/backfill-call-identity
 *   bounded window: GET /api/backfill-call-identity?days=90&limit=200&offset=0
 *   whole table:    GET /api/backfill-call-identity?days=0
 *   preview only:   GET /api/backfill-call-identity?dry=true   (writes nothing)
 *
 * Pages via limit/offset and returns next_offset; walk until null.
 * Env: SUPABASE_URL, SUPABASE_SERVICE_KEY (or SUPABASE_KEY).
 */

export const config = { maxDuration: 60 };

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;

const last10 = (v) => (v || '').replace(/\D/g, '').slice(-10);

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Use GET' });
  }
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return res.status(200).json({ ok: false, error: 'Supabase not configured' });
  }

  const limit  = Math.min(parseInt(req.query?.limit, 10) || 200, 1000);
  const offset = Math.max(parseInt(req.query?.offset, 10) || 0, 0);
  const days   = req.query?.days === undefined ? 90 : Math.max(parseInt(req.query?.days, 10) || 0, 0);
  const dry    = String(req.query?.dry) === 'true';

  const sbHeaders = {
    'Content-Type': 'application/json',
    'apikey': SUPABASE_KEY,
    'Authorization': `Bearer ${SUPABASE_KEY}`
  };

  try {
    // 1) Build a last-10-phone -> {id, ghl_contact_id} map from the contacts
    //    mirror (only contacts that carry a ghl_contact_id). First phone wins.
    const contacts = await fetch(
      `${SUPABASE_URL}/rest/v1/contacts?select=id,ghl_contact_id,phone&ghl_contact_id=not.is.null&limit=20000`,
      { headers: sbHeaders }
    ).then(r => r.json()).catch(() => []);
    if (!Array.isArray(contacts)) {
      return res.status(200).json({ ok: false, error: 'Unexpected contacts response', detail: contacts });
    }
    const byPhone = new Map();
    for (const c of contacts) {
      const k = last10(c.phone);
      if (k.length === 10 && !byPhone.has(k)) byPhone.set(k, { id: c.id, ghl_contact_id: c.ghl_contact_id });
    }

    // 2) Fetch a page of calls that still need linking (ghl_contact_id null).
    let callsUrl =
      `${SUPABASE_URL}/rest/v1/voice_agent_calls` +
      `?select=id,caller_phone,contact_id,created_at` +
      `&ghl_contact_id=is.null&caller_phone=not.is.null` +
      `&order=created_at.desc&limit=${limit}&offset=${offset}`;
    if (days > 0) {
      const since = new Date(Date.now() - days * 86400000).toISOString();
      callsUrl += `&created_at=gte.${encodeURIComponent(since)}`;
    }
    const calls = await fetch(callsUrl, { headers: sbHeaders }).then(r => r.json()).catch(() => []);
    if (!Array.isArray(calls)) {
      return res.status(200).json({ ok: false, error: 'Unexpected calls response', detail: calls });
    }

    let linked = 0, unmatched = 0, noPhone = 0, errors = 0;
    const samples = [];

    for (const call of calls) {
      const k = last10(call.caller_phone);
      if (k.length !== 10) { noPhone++; continue; }
      const hit = byPhone.get(k);
      if (!hit) { unmatched++; continue; }

      if (dry) {
        linked++;
        if (samples.length < 20) samples.push({ id: call.id, ghl_contact_id: hit.ghl_contact_id });
        continue;
      }

      const body = { ghl_contact_id: hit.ghl_contact_id, updated_at: new Date().toISOString() };
      if (!call.contact_id) body.contact_id = hit.id; // never overwrite an existing link
      try {
        const r = await fetch(
          `${SUPABASE_URL}/rest/v1/voice_agent_calls?id=eq.${encodeURIComponent(call.id)}`,
          { method: 'PATCH', headers: { ...sbHeaders, 'Prefer': 'return=minimal' }, body: JSON.stringify(body) }
        );
        if (r.ok) {
          linked++;
          if (samples.length < 20) samples.push({ id: call.id, ghl_contact_id: hit.ghl_contact_id });
        } else {
          errors++;
        }
      } catch (e) {
        errors++;
      }
    }

    const nextOffset = calls.length >= limit ? offset + limit : null;
    console.log('backfill-call-identity —', dry ? 'DRY' : 'write',
      '| window:', days ? days + 'd' : 'all',
      '| offset:', offset, '| scanned:', calls.length,
      '| linked:', linked, '| unmatched:', unmatched, '| no_phone:', noPhone, '| errors:', errors,
      nextOffset !== null ? '| next_offset ' + nextOffset : '| done');

    return res.status(200).json({
      ok: true,
      mode: dry ? 'dry-run (nothing written)' : 'write',
      window_days: days || 'all',
      offset,
      scanned: calls.length,
      linked,
      unmatched_no_contact: unmatched,
      skipped_no_phone: noPhone,
      errors,
      next_offset: nextOffset,
      samples,
      note: nextOffset !== null
        ? 'More rows remain — call again with offset=' + nextOffset + ' until next_offset is null.'
        : 'All eligible rows in this window scanned.'
    });
  } catch (e) {
    console.error('backfill-call-identity error:', e.message);
    return res.status(200).json({ ok: false, error: e.message });
  }
}
