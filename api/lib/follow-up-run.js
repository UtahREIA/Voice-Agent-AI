/**
 * follow-up-run.js — Daily post-call follow-up send job (items 1086 / 900)
 *
 * End-of-call, ghl-sync already infers a follow_up_group and a safe check_in_message
 * draft onto every voice_agent_calls row (see pickFollowUpGroup in ghl-sync.js). This
 * daily job turns those into actual check-ins:
 *   1. Load the active follow_up_timing cadence (8 groups; the operational source,
 *      David A0 2026-12-29). Only groups with sends_text=true produce a caller draft.
 *   2. Find calls whose follow-up day has arrived (call date + first/second touch days),
 *      excluding TESTING fixtures and calls with no phone.
 *   3. Draft the check-in (stored check_in_message by default; Claude only if enabled).
 *   4. Queue it in follow_up_queue as 'pending_approval' and POST to the GHL workflow,
 *      which creates an approval task on the contact. Nothing here sends an SMS.
 *
 * Send policy (David A2 2026-12-29): a human approves each draft for the first two weeks,
 * then auto-send within guardrails. The phase is carried by FOLLOWUP_AUTOSEND and the
 * `autosend` flag on the payload / queue row; the GHL workflow decides approve-task vs send.
 *
 * cannot_place (David A7) is review-only (sends_text=false in follow_up_timing), so it
 * never produces a caller draft here; its internal review is a GHL-side concern.
 *
 * INERT until GHL_FOLLOWUP_WEBHOOK_URL is set (drafts + queues, POSTs nothing), so
 * deploying cannot message anyone before ops wires the workflow. Idempotent per
 * (call_id, touch_number) via the follow_up_queue unique key, so a re-run never
 * double-queues. Dry-runs compose only and write nothing. No em dashes, no URLs read
 * aloud, closing word Mahalo (brand rules).
 *
 * Trigger: called nightly from sync-ghl-objects.js (Hobby cron cap), and directly via
 * GET /api/follow-up-run for manual runs and dry-runs.
 *
 * Env: SUPABASE_URL, SUPABASE_SERVICE_KEY (or SUPABASE_KEY), GHL_FOLLOWUP_WEBHOOK_URL,
 *      FOLLOWUP_AUTOSEND ('true' = auto phase; default approval phase), CRON_SECRET
 *      (gate on the HTTP wrapper), ANTHROPIC_API_KEY + FOLLOWUP_DRAFT_MODEL (optional
 *      Claude drafting; default is the deterministic stored draft).
 */

const DAY_MS = 86400000;
const DEFAULT_SCAN_DAYS = 100; // covers the longest cadence (deciding, 2nd touch day 90)

// --- pure helpers (unit-tested; no network) --------------------------------

export function last10(v) {
  return String(v || '').replace(/\D/g, '').slice(-10);
}

// TESTING/Testing records are intentional fixtures: never follow up with them.
export function isTestingName(name) {
  return /testing/i.test(String(name || ''));
}

export function firstName(v) {
  const n = String(v || '').trim().split(/\s+/)[0];
  return (!n || n.includes('<') || /unknown/i.test(n)) ? 'there' : n;
}

function toDateOnly(d) {
  return new Date(d).toISOString().slice(0, 10);
}

/**
 * Which touches are due for a call as of `now`, given its cadence row.
 * Returns [{ touch_number, scheduled_for }]. A touch is due once the call's
 * age reaches its touch-day offset; a missed day still surfaces (due in the
 * past), so the job catches up if it did not run.
 */
export function dueTouches(call, timing, now = new Date()) {
  const out = [];
  const created = new Date(call.created_at);
  if (isNaN(created)) return out;
  if (!timing || timing.sends_text !== true) return out;

  const nowMs = new Date(now).getTime();
  const consider = (days, touchNumber) => {
    if (days === null || days === undefined || days === '') return; // Number(null) === 0
    const n = Number(days);
    if (!Number.isFinite(n) || n < 0) return;
    const dueMs = created.getTime() + n * DAY_MS;
    if (nowMs >= dueMs) out.push({ touch_number: touchNumber, scheduled_for: toDateOnly(dueMs) });
  };
  consider(timing.first_touch_days, 1);
  consider(timing.second_touch_days, 2);
  return out;
}

/**
 * Choose the draft text + its source. Claude text wins when supplied; otherwise
 * the stored end-of-call draft; otherwise a minimal brand-safe fallback.
 */
export function pickDraft(call, opts = {}) {
  const claude = String(opts.claudeText || '').trim();
  if (claude) return { text: claude.slice(0, 480), source: 'claude' };
  const stored = String(call.check_in_message || '').trim();
  if (stored) return { text: stored.slice(0, 480), source: 'stored' };
  const name = firstName(call.caller_name);
  return {
    text: `Hi ${name}, it is Lani from Utah REIA. Just checking in on where you are with your investing goals. How is it going? Reply here anytime. Mahalo.`,
    source: 'builder'
  };
}

// --- optional Claude drafting (dormant unless both env vars are set) --------

async function draftWithClaude(call) {
  const key = process.env.ANTHROPIC_API_KEY;
  const model = process.env.FOLLOWUP_DRAFT_MODEL;
  if (!key || !model) return null; // not configured -> deterministic fallback
  const name = firstName(call.caller_name);
  const need = String(call.next_needs || call.recommended_next || '').trim().slice(0, 300);
  const sys =
    'You write one short SMS check-in from Lani at Utah REIA to a real estate investor she spoke with. ' +
    'Rules: under 320 characters. Warm, plain, specific to their next step. No loan, legal, or tax advice. ' +
    'No claims beyond what is given. No URLs. No em dashes. Start with "Hi <first name>, it is Lani from Utah REIA." ' +
    'End with "Mahalo." Output only the message text.';
  const user = `First name: ${name}\nTheir next step / need: ${need || '(not captured)'}\nWrite the check-in.`;
  try {
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model,
        max_tokens: 300,
        system: sys,
        messages: [{ role: 'user', content: user }]
      })
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    const text = Array.isArray(data?.content)
      ? data.content.map(c => c?.text || '').join(' ').trim()
      : '';
    return text || null;
  } catch {
    return null;
  }
}

// --- main -------------------------------------------------------------------

/**
 * @param {object} opts
 * @param {boolean} [opts.dry]     compose only, write/POST nothing
 * @param {number}  [opts.days]    how many days back to scan (default 100)
 * @param {number}  [opts.limit]   max calls to process (safety bound)
 * @param {Date}    [opts.now]     override "now" (tests)
 * @param {string}  [opts.trigger] label for logs
 */
export async function generateFollowUps(opts = {}) {
  const dry = !!opts.dry;
  const trigger = opts.trigger || 'manual';
  const now = opts.now ? new Date(opts.now) : new Date();
  const scanDays = Number.isFinite(Number(opts.days)) ? Number(opts.days) : DEFAULT_SCAN_DAYS;
  const limit = Number.isFinite(Number(opts.limit)) ? Number(opts.limit) : 1000;

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;
  const WEBHOOK_URL = process.env.GHL_FOLLOWUP_WEBHOOK_URL || '';
  const autosend = String(process.env.FOLLOWUP_AUTOSEND) === 'true';
  if (!SUPABASE_URL || !SUPABASE_KEY) return { ok: false, error: 'Supabase not configured' };

  const sb = {
    'Content-Type': 'application/json',
    'apikey': SUPABASE_KEY,
    'Authorization': `Bearer ${SUPABASE_KEY}`
  };
  const inert = !WEBHOOK_URL;

  // 1) Active cadence. Only text-sending groups produce a caller draft here.
  const timingRows = await fetch(
    `${SUPABASE_URL}/rest/v1/follow_up_timing?select=group_key,sends_text,first_touch_days,second_touch_days&is_active=eq.true&limit=1000`,
    { headers: sb }
  ).then(r => r.json()).catch(() => []);
  if (!Array.isArray(timingRows)) return { ok: false, error: 'Unexpected follow_up_timing response', detail: timingRows };
  const timingByGroup = new Map();
  for (const t of timingRows) timingByGroup.set(t.group_key, t);
  const sendingGroups = timingRows.filter(t => t.sends_text === true).map(t => t.group_key);

  const summary = {
    ok: true, trigger, autosend, inert, dry,
    scanned_days: scanDays,
    candidates: 0, due_touches: 0, queued: 0, already_queued: 0,
    posted: 0, inert_rows: 0, errors: 0, details: []
  };
  if (!sendingGroups.length) { summary.note = 'no text-sending groups active'; return summary; }

  // 2) Calls in the scan window that landed in a text-sending group, with a phone,
  //    excluding TESTING fixtures. follow_up_group=in.(...) filters server-side.
  const sinceISO = new Date(now.getTime() - scanDays * DAY_MS).toISOString();
  const inList = `(${sendingGroups.map(g => `"${g}"`).join(',')})`;
  const callsUrl = `${SUPABASE_URL}/rest/v1/voice_agent_calls`
    + `?select=id,follow_up_group,ghl_contact_id,contact_id,caller_name,caller_phone,next_needs,recommended_next,check_in_message,created_at`
    + `&follow_up_group=in.${encodeURIComponent(inList)}`
    + `&caller_phone=not.is.null`
    + `&caller_name=not.ilike.${encodeURIComponent('*testing*')}`
    + `&created_at=gte.${encodeURIComponent(sinceISO)}`
    + `&order=created_at.asc&limit=${limit}`;
  const calls = await fetch(callsUrl, { headers: sb }).then(r => r.json()).catch(() => []);
  if (!Array.isArray(calls)) return { ok: false, error: 'Unexpected voice_agent_calls response', detail: calls };
  summary.candidates = calls.length;

  for (const call of calls) {
    if (isTestingName(call.caller_name)) continue;       // double-guard
    if (!last10(call.caller_phone)) continue;            // no reachable number
    const timing = timingByGroup.get(call.follow_up_group);
    const touches = dueTouches(call, timing, now);
    if (!touches.length) continue;

    let claudeText = null;
    if (!dry) claudeText = await draftWithClaude(call); // dormant unless configured
    const draft = pickDraft(call, { claudeText });

    for (const t of touches) {
      summary.due_touches++;
      const row = {
        call_id: call.id,
        touch_number: t.touch_number,
        follow_up_group: call.follow_up_group,
        ghl_contact_id: call.ghl_contact_id || null,
        contact_id: call.contact_id || null,
        caller_name: call.caller_name || null,
        caller_phone: call.caller_phone || null,
        next_needs: call.next_needs || null,
        draft_message: draft.text,
        draft_source: draft.source,
        scheduled_for: t.scheduled_for,
        status: 'pending_approval',
        autosend
      };

      if (dry) {
        summary.queued++; // would queue
        summary.details.push({ call_id: call.id, touch: t.touch_number, group: call.follow_up_group, status: 'dry_would_queue', source: draft.source });
        continue;
      }

      // Insert, ignoring an existing (call_id, touch_number). return=representation
      // so an empty array means it was already queued.
      let inserted;
      try {
        const resp = await fetch(
          `${SUPABASE_URL}/rest/v1/follow_up_queue?on_conflict=call_id,touch_number`,
          { method: 'POST', headers: { ...sb, 'Prefer': 'resolution=ignore-duplicates,return=representation' }, body: JSON.stringify(row) }
        );
        inserted = resp.ok ? await resp.json().catch(() => []) : null;
        if (!resp.ok) { summary.errors++; summary.details.push({ call_id: call.id, touch: t.touch_number, status: 'insert_error', http: resp.status }); continue; }
      } catch (e) {
        summary.errors++; summary.details.push({ call_id: call.id, touch: t.touch_number, status: 'insert_exception', error: e.message }); continue;
      }
      if (!Array.isArray(inserted) || !inserted.length) {
        summary.already_queued++;
        continue; // existing row -> do not re-POST
      }
      summary.queued++;
      const queued = inserted[0];

      if (inert) { summary.inert_rows++; summary.details.push({ call_id: call.id, touch: t.touch_number, group: call.follow_up_group, status: 'inert_no_webhook', source: draft.source }); continue; }

      // Hand to the GHL workflow: approval task (approval phase) or send (auto phase).
      try {
        const payload = {
          event: 'followup_due',
          queue_id: queued.id,
          call_id: call.id,
          touch_number: t.touch_number,
          follow_up_group: call.follow_up_group,
          ghl_contact_id: call.ghl_contact_id || null,
          caller_name: call.caller_name || null,
          first_name: firstName(call.caller_name),
          caller_phone: call.caller_phone || null,
          next_needs: call.next_needs || null,
          draft_message: draft.text,
          scheduled_for: t.scheduled_for,
          autosend,
          generated_at: new Date().toISOString()
        };
        const resp = await fetch(WEBHOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        if (!resp.ok) { summary.errors++; summary.details.push({ call_id: call.id, touch: t.touch_number, status: 'webhook_error', http: resp.status }); continue; }
        summary.posted++;
        summary.details.push({ call_id: call.id, touch: t.touch_number, group: call.follow_up_group, status: 'queued_and_posted', source: draft.source });
      } catch (e) {
        summary.errors++; summary.details.push({ call_id: call.id, touch: t.touch_number, status: 'webhook_exception', error: e.message });
      }
    }
  }

  console.log('follow-up-run —', trigger,
    '| candidates:', summary.candidates, '| due:', summary.due_touches,
    '| queued:', summary.queued, '| already:', summary.already_queued,
    '| posted:', summary.posted, '| errors:', summary.errors,
    inert ? '| INERT (no webhook url)' : '', autosend ? '| AUTOSEND' : '| APPROVAL', dry ? '| DRY' : '');

  return summary;
}
