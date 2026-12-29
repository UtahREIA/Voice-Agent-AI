/**
 * ghl-sync.js — Utah REIA Voice Agent Post-Call Sync
 *
 * This is the Vapi server URL endpoint. It receives ALL Vapi webhook events
 * during and after every voice agent call.
 *
 * Two event types are handled:
 *
 * 1. conversation-update — fires mid-call whenever the conversation changes.
 *    We use this to detect when a caller speaks their phone number and inject
 *    their member profile from Supabase back into the conversation so Claude
 *    can personalize the response. This is the mid-call member recognition system.
 *    NOTE: This path is a fallback — pre-call lookup in index.html is the primary
 *    member recognition method. This handles cases where the pre-call lookup missed.
 *
 * 2. end-of-call-report — fires after every call ends with structured outputs,
 *    transcript, and call metadata. We use this to:
 *    - Send the call data to the GHL inbound webhook (triggers the post-call workflow)
 *    - Upsert the contact and investor profile in Supabase
 *    - Update GHL contact custom fields via the v2 API using the Private Integration Token
 *    - Write a readiness survey record to Supabase for Map 1 classification
 *
 * Environment variables required:
 *   SUPABASE_URL           — Supabase project URL
 *   SUPABASE_SERVICE_KEY   — Supabase service role key (bypasses RLS)
 *   GHL_WEBHOOK_URL        — GHL inbound webhook URL for the Voice Agent Lead workflow
 *   GHL_API_KEY            — GHL Private Integration Token for v2 API custom field updates
 *   GHL_PARTNER_WEBHOOK_URL — (optional) GHL inbound webhook for the "Voice Agent -
 *                             Partner Referral Notice" workflow. When set, STEP 7 posts
 *                             one notice per delivered partner. Unset = no partner notices.
 *
 * GHL Location ID: DNirEjy0ejVwbHsaBYrn
 * Vapi Assistant ID (V2 live): 39e25be8-2e81-4df5-a314-e741b3a31160
 *   (V1 assistant 92018c4f was retired on 2026-11-24.)
 */

import { loadRefs, createRoadmap } from './lib/roadmap-generator.js';
import { parseDealCount } from './lib/deal-count.js';

// A phone value is only usable if it carries a full 10-digit number. Junk like
// "<UNKNOWN>" (what Vapi emits when it never captured a number) is truthy but
// has no digits, so without this guard it beats the real preCallPhone injected
// by the widget and the call record saves no phone at all (bug 657).
function phoneHas10(v) {
  return (v || '').replace(/\D/g, '').length >= 10;
}

// Lani's `strategies` structured output should be a short list of strategy tags,
// but it sometimes returns a paragraph of the model's own reasoning (bug 698:
// "The caller Chris and his partner Jared are dealing with a partnership split
// involving a 9-property LLC"). Splitting that on commas pollutes
// voice_agent_calls.strategies and feeds the roadmap a junk strategy. This guard
// keeps only tag-like pieces and drops prose, so junk never persists or routes.
// Bare "no strategy" sentinels Lani sometimes emits. They are short and read
// like a tag, so the prose checks below miss them and they persist (call
// 01a29b3f saved strategies=["none"], which then surfaces as the returning
// greeting topic and in investor_profiles.investing_interests).
const NON_STRATEGY_SENTINELS = new Set([
  'none', 'no', 'n/a', 'na', 'n a', 'nil', 'nan', 'null', 'undefined',
  'unknown', 'no strategy', 'no strategies', 'not applicable'
]);

// A real strategy is short (<= 5 words, <= 40 chars), has no sentence
// punctuation, and does not read like narration.
export function sanitizeStrategies(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw || '').split(',');
  const isProse = (s) => {
    const t = String(s).trim();
    if (!t) return true;
    if (NON_STRATEGY_SENTINELS.has(t.toLowerCase())) return true; // bare non-strategy sentinel
    if (t.length > 40) return true;                       // long clause, not a tag
    if (t.split(/\s+/).length > 4) return true;           // real tags are <= 4 words
    if (/[;:!?]/.test(t)) return true;                    // sentence punctuation
    if (/^(they|he|she|we|i|it|his|her|their|our|a|an|the)\b/i.test(t)) return true; // narration start
    if (/\b(caller|partner|dealing|involving|needs?|wants?|mentioned|discussed|owns?|trying|figure|understand|options|property|llc|split)\b/i.test(t)) return true; // narration words
    return false;
  };
  const cleaned = arr.map(s => String(s).trim()).filter(s => s && !isProse(s));
  return [...new Set(cleaned)].slice(0, 6); // a real caller names a handful, not a dozen
}

// 539 write-side guard. Identity resolves on phone/email, so a caller who has
// called before is matched to their existing contact. The last name, though,
// comes from the transcriber and is often misheard ("Borden" -> "Morning",
// "Boarding", "Aborted"). Writing that voice name back would RENAME the
// established contact in GHL and Supabase. This picker keeps the established
// name unless the voice name is a safe enrichment: same first name AND strictly
// more words (e.g. "Chris" -> "Chris Borden"). A differing or shorter voice
// name is treated as unverified and discarded. With no established name (new
// caller) the voice name is used unchanged. Intentional name corrections go
// through the chat-5 spell-back path, not through a one-off mis-transcription.
export function pickTrustedName(establishedName, voiceName) {
  const est = String(establishedName || '').trim();
  const voice = String(voiceName || '').trim();
  if (!est) return voice;                 // new contact — nothing to protect
  if (!voice) return est;                  // never blank an established name
  const firstWord = (n) => n.split(/\s+/)[0].toLowerCase();
  const enriches = firstWord(voice) === firstWord(est)
    && voice.split(/\s+/).length > est.split(/\s+/).length;
  return enriches ? voice : est;           // differing last name -> keep established
}

// --- Follow-up grouping (backlog item 1086) --------------------------------
// Inference-only: at end-of-call, pick a follow-up cadence group, draft a
// check-in SMS, and summarise "next needs" from fields the call already
// produced. Nothing new is collected and nothing is sent here. The group maps
// to a row in the follow_up_timing table; a separate GHL workflow (pending
// Chris) is what actually sends the text / makes the task / creates a review.
//
// Priority is first-match-wins. "delivered" = the call produced something
// actionable (a vendor match, an educator match, or a recommended next step).
//   vendor       -> vendor-enrollment fork (no caller check-in)
//   hangup       -> nothing delivered AND the call was cut short (no text)
//   cannot_place -> nothing delivered but the call ran a real conversation
//   urgent       -> delivered AND the caller signalled a deadline/emergency
//   acting_now / preparing / deciding -> delivered, mapped from investor stage
//
// NOT inferred here: 'member'. Member status is not on the structured payload
// at end-of-call, so suppressing check-ins for existing members must happen in
// the GHL workflow (via the member tag), not in this function.
const FOLLOWUP_URGENT_PATTERNS = [
  'deadline', 'closing', 'close by', 'under contract', 'time sensitive',
  'time-sensitive', 'asap', 'urgent', 'emergency', 'right away', 'immediately',
  'this week', 'by friday', 'by monday', 'by the end of', 'days to close',
  'foreclosure', 'pre-foreclosure', 'preforeclosure', 'short sale', 'auction',
  'eviction', 'leak', 'flood', 'burst pipe', 'no heat', 'tenant emergency'
];

// Vapi investorStage output (and lowercase variants) -> follow-up cadence.
const FOLLOWUP_STAGE_TO_GROUP = {
  'exploring': 'deciding',
  'exploring / new': 'deciding',
  'getting started': 'preparing',
  'active investor': 'acting_now',
  'active': 'acting_now',
  'experienced investor': 'acting_now',
  'experienced': 'acting_now',
  'veteran': 'acting_now'
};

// endedReason substrings that mean the call was cut short (technical drop or a
// quick bail), as opposed to a normal end. 'customer-ended-call' is NOT here:
// it is the ordinary way almost every completed call ends, so it cannot flag a
// hangup on its own.
const FOLLOWUP_CUTSHORT_REASONS = [
  'did-not-answer', 'silence', 'no-speech', 'error', 'provider',
  'disconnect', 'failed', 'timed-out'
];

export function pickFollowUpGroup(input = {}) {
  const {
    isVendor = false,
    investorStage = '',
    blocker = '',
    goals = '',
    summary = '',
    recommendedNext = '',
    vendorMatches = '',
    educatorMatch = '',
    endedReason = '',
    callDurationSecs = null
  } = input;

  if (isVendor) return 'vendor';

  const delivered = Boolean(
    String(vendorMatches || '').trim() ||
    String(educatorMatch || '').trim() ||
    String(recommendedNext || '').trim()
  );

  if (!delivered) {
    const er = String(endedReason || '').toLowerCase();
    const dur = Number(callDurationSecs);
    const cutShort =
      FOLLOWUP_CUTSHORT_REASONS.some(r => er.includes(r)) ||
      (Number.isFinite(dur) && dur > 0 && dur < 25) ||
      (!er && !investorStage && !blocker && !goals && !summary);
    return cutShort ? 'hangup' : 'cannot_place';
  }

  const haystack = [blocker, goals, summary, recommendedNext]
    .map(s => String(s || '').toLowerCase()).join(' ');
  if (FOLLOWUP_URGENT_PATTERNS.some(p => haystack.includes(p))) return 'urgent';

  const key = String(investorStage || '').trim().toLowerCase();
  return FOLLOWUP_STAGE_TO_GROUP[key] || 'deciding';
}

// A compact, machine-usable "what they need next" line for the team / workflow.
// Prefers the recommended next step, else falls back to the concrete signals.
export function buildNextNeeds(input = {}) {
  const { recommendedNext = '', blocker = '', goals = '', specificNeed = '' } = input;
  const rec = String(recommendedNext || '').trim();
  if (rec) return rec.replace(/\s+/g, ' ').slice(0, 500);
  const parts = [specificNeed, blocker, goals]
    .map(s => String(s || '').trim()).filter(Boolean);
  return parts.join('; ').replace(/\s+/g, ' ').slice(0, 500);
}

// SMS check-in DRAFT. Only the text-sending cadences get one; vendor / hangup
// return ''. This is a safe fallback only — final copy belongs to the brand
// voice and the GHL workflow may override it. No URLs (they ride a separate
// link step) and no em dashes, per the house rules.
export function buildCheckInMessage(group, firstName = '', nextNeeds = '') {
  const textGroups = new Set(['urgent', 'acting_now', 'preparing', 'deciding', 'cannot_place']);
  if (!textGroups.has(group)) return '';
  const name = String(firstName || '').trim().split(/\s+/)[0] || 'there';
  const need = String(nextNeeds || '').trim().replace(/\s+/g, ' ').slice(0, 180);
  if (group === 'cannot_place') {
    return `Hi ${name}, it is Lani from Utah REIA. I am still working on finding the right person for what you need. Reply here and the team will help you directly. Mahalo.`;
  }
  const tail = need
    ? `Just checking in on your next step: ${need}. How is it going?`
    : 'Just checking in on where you are with your investing goals. How is it going?';
  return `Hi ${name}, it is Lani from Utah REIA. ${tail} Reply here anytime. Mahalo.`;
}

// --- Short-call guessed-strategy guard (Dec 11 daily review) ---------------
// On a very short call Lani sometimes INFERS a strategy the caller never named
// and it persists, so the next call's greeting recites the wrong topic and the
// caller has to correct it (34s "buying a duplex" call saved house_hacking;
// the returning greeting then said "talking about house hacking"). This guard
// keeps a strategy on a short call only when the CALLER's own words hint at it.
// It never looks at Lani's turns, so a topic Lani introduced does not count.

// Natural-language cues, in the caller's words, that corroborate a token.
const STRATEGY_CUES = {
  buy_and_hold:         ['buy and hold', 'buy-and-hold', 'rental', 'rent out', 'rent it', 'rent them', 'rent both', 'landlord', 'long term', 'long-term', 'hold', 'cash flow', 'cashflow'],
  buy_and_hold_rentals: ['buy and hold', 'rental', 'rent out', 'rent them', 'rent both', 'landlord', 'long term', 'long-term', 'hold', 'cash flow', 'cashflow'],
  fix_and_flip:         ['flip', 'fix and flip', 'fix-and-flip', 'rehab', 'renovate', 'fixer'],
  house_hacking:        ['house hack', 'house-hack', 'househack', 'hacking'],
  creative_financing:   ['creative financ', 'subject to', 'subject-to', 'sub2', 'sub 2', 'seller financ', 'owner financ', 'lease option', 'lease-option'],
  passive_investing:    ['passive', 'limited partner', 'hands off', 'hands-off', 'silent partner', 'invest with'],
  passive_investments:  ['passive', 'limited partner', 'hands off', 'hands-off', 'silent partner', 'invest with'],
  raising_capital:      ['raise capital', 'raising capital', 'raise money', 'raising money', 'other people', 'investor money', 'opm'],
  wholesaling:          ['wholesale', 'wholesaling', 'assign', 'assignment'],
  wholesale:            ['wholesale', 'wholesaling', 'assign', 'assignment'],
  brrrr:                ['brrrr', 'burr', 'refinance out'],
  short_term_rental:    ['short term', 'short-term', 'airbnb', 'air bnb', 'vacation rental', 'vrbo', 'str'],
  notes_lending:        ['note', 'notes', 'lending', 'private lend', 'trust deed'],
  notes_and_lending:    ['note', 'notes', 'lending', 'private lend', 'trust deed'],
  syndications_and_funds: ['syndicat', 'fund'],
  syndication_and_funds:  ['syndicat', 'fund'],
  commercial:           ['commercial', 'office', 'retail', 'industrial', 'warehouse', 'multifamily', 'multi family', 'multi-family', 'apartment'],
  development:          ['develop', 'ground up', 'ground-up', 'new construction']
};

// Lowercased concatenation of only the caller's ("User:") transcript turns.
// Vapi end-of-call transcripts are newline-separated "AI: ..." / "User: ..."
// lines; we drop the AI lines so a topic Lani raised cannot corroborate itself.
export function callerWords(transcript) {
  return String(transcript || '')
    .split(/\r?\n/)
    .filter(line => /^\s*user\s*:/i.test(line))
    .map(line => line.replace(/^\s*user\s*:/i, ' '))
    .join(' ')
    .toLowerCase();
}

// Calls at or over this many seconds are trusted as-is; only shorter calls are
// guarded, matching the "under about a minute" intent of the review note.
const SHORT_CALL_FLOOR_SECS = 60;

// Drop strategies the caller never hinted at, but ONLY on short calls. On calls
// at/over the floor, or when the duration is unknown, or when there is no caller
// text to check, strategies pass through unchanged (never strip on a guess).
export function filterShortCallStrategies(strategiesArray, opts = {}) {
  const { callDurationSecs = null, transcript = '' } = opts;
  const arr = Array.isArray(strategiesArray) ? strategiesArray : [];
  const dur = Number(callDurationSecs);
  if (!Number.isFinite(dur) || dur <= 0 || dur >= SHORT_CALL_FLOOR_SECS) return arr;
  const said = callerWords(transcript);
  if (!said.trim()) return arr;            // no caller words captured -> do not strip
  return arr.filter(tok => {
    const key = String(tok || '').toLowerCase().trim();
    if (!key) return false;
    const phrases = STRATEGY_CUES[key] || [key.replace(/_/g, ' ')];
    return phrases.some(p => said.includes(p));
  });
}

// Call duration in whole seconds from a Vapi end-of-call payload, or null.
// Mirrors the fallback chain the STEP 7 write uses (durationSeconds, then
// durationMs, then endedAt - startedAt).
export function callDurationSecsFromPayload(payload) {
  const msg = (payload && payload.message) || {};
  const dSecs = Number(msg.durationSeconds);
  if (Number.isFinite(dSecs) && dSecs > 0) return Math.round(dSecs);
  const dMs = Number(msg.durationMs);
  if (Number.isFinite(dMs) && dMs > 0) return Math.round(dMs / 1000);
  const s = msg.startedAt || msg.call?.startedAt || payload?.call?.startedAt || null;
  const e = msg.endedAt   || msg.call?.endedAt   || payload?.call?.endedAt   || null;
  if (s && e) {
    const n = Math.round((new Date(e) - new Date(s)) / 1000);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// This end-of-call handler intentionally waits ~8s for the GHL workflow to create the
// contact (STEP 6) and then does the GHL v2 updates + Supabase writes (STEP 7 call-history
// save, STEP 8 roadmap). On Vercel's 10s default that work can be killed before the STEP 7
// save runs, silently dropping call records. Give it real headroom like purge/reconcile do.
export const config = { maxDuration: 60 };

// ---------------------------------------------------------------------------
// ROADMAP CREATION (post-call, awaited — safe here because this handler runs
// after the caller has already hung up; nothing here can affect the live call).
// Cached across warm invocations of this function so a repeat call doesn't
// re-fetch the archetype/phase/strategy reference tables from Supabase.
// ---------------------------------------------------------------------------
let _roadmapRefsPromise = null;
function ensureRoadmapRefs() {
  if (!_roadmapRefsPromise) {
    _roadmapRefsPromise = loadRefs(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY)
      .catch(err => { _roadmapRefsPromise = null; throw err; });
  }
  return _roadmapRefsPromise;
}

export default async function handler(req, res) {
  // Only accept POST requests — Vapi always POSTs to this endpoint
  if (req.method !== 'POST') return res.status(405).end();

  // Optional shared-secret gate for the Vapi webhook. NON-BREAKING: only
  // enforced once VAPI_WEBHOOK_SECRET is set in the environment. When set, Vapi
  // must send the matching x-vapi-secret header (its server-URL secret); any
  // other POST is a spoof and is rejected. Until the env var is set this is a
  // no-op, so live calls keep working after deploy. Activation is a coordinated
  // step: set VAPI_WEBHOOK_SECRET in Vercel AND the Vapi server-URL secret.
  const vapiWebhookSecret = process.env.VAPI_WEBHOOK_SECRET;
  if (vapiWebhookSecret && req.headers['x-vapi-secret'] !== vapiWebhookSecret) {
    console.warn('ghl-sync: rejected request with missing/invalid x-vapi-secret');
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }

  try {
    const payload = req.body;

    // Vapi sends event type in different places depending on the event
    // For end-of-call-report it's at payload.message.type
    // For conversation-update it's also at payload.message.type
    const eventType = payload.message?.type || payload.type;

    console.log('Vapi event received:', eventType);

    // =========================================================
    // PATH 1: CONVERSATION-UPDATE — Mid-call member recognition
    // =========================================================
    // When Vapi sends a conversation-update, we scan the latest user messages
    // for a phone number. If found and not already looked up, we query Supabase
    // and inject the member profile as a system message back to Claude.
    // This allows Claude to personalize the conversation mid-call.
    if (eventType === 'conversation-update') {
      const messages = payload.message?.conversation || payload.conversation || [];

      // Scan user messages in reverse (most recent first) to find a phone number
      // A phone number is identified as any message with 10+ digits when stripped
      const phoneMessage = messages
        .filter(m => m.role === 'user')
        .reverse()
        .find(m => {
          const digits = (m.content || m.message || '').replace(/\D/g, '');
          return digits.length >= 10;
        });

      // No phone number detected in conversation yet — nothing to do
      if (!phoneMessage) {
        return res.status(200).json({ ok: true });
      }

      const rawPhone = (phoneMessage.content || phoneMessage.message || '');
      const digits = rawPhone.replace(/\D/g, '').slice(-10);

      // Prevent duplicate lookups — check if we already injected a MEMBER_PROFILE
      // system message earlier in this conversation
      const alreadyLookedUp = messages.some(m =>
        m.role === 'system' && (m.content || '').includes('MEMBER_PROFILE:')
      );

      if (alreadyLookedUp) {
        return res.status(200).json({ ok: true });
      }

      const SUPABASE_URL = process.env.SUPABASE_URL;
      const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;

      if (!SUPABASE_URL || !SUPABASE_KEY || !digits) {
        return res.status(200).json({ ok: true });
      }

      try {
        // Query Supabase contacts — fetch up to 500 with phones for digit matching
        // NOTE: This is limited to 500 rows. The pre-call lookup in index.html
        // uses a direct formatted phone query which is more reliable for large datasets.
        const contactResp = await fetch(
          `${SUPABASE_URL}/rest/v1/contacts?select=id,full_name,phone,membership_status,membership_type,is_board_member,last_reia_event&phone=not.is.null&limit=500`,
          {
            headers: {
              'Content-Type': 'application/json',
              'apikey': SUPABASE_KEY,
              'Authorization': `Bearer ${SUPABASE_KEY}`
            }
          }
        );

        const contacts = await contactResp.json();

        // Match by stripping all non-digits and comparing last 10 digits
        // This handles formats like (801) 234-5678, +18012345678, 8012345678
        const match = Array.isArray(contacts)
          ? contacts.find(c => c.phone && c.phone.replace(/\D/g, '').slice(-10) === digits)
          : null;

        if (!match) {
          console.log('Member not found for phone:', digits);
          // Return a not_found marker so Claude knows to continue with normal intake
          return res.status(200).json({
            messageResponse: {
              content: `MEMBER_PROFILE: not_found. Phone ${digits} was searched but no match found in Utah REIA member database. Continue with normal diagnostic flow.`
            }
          });
        }

        const contactId = match.id;
        console.log('Member found:', match.full_name, '| id:', contactId);

        // Fetch investor profile for this contact (strategy, stage, goals)
        const profileResp = await fetch(
          `${SUPABASE_URL}/rest/v1/investor_profiles?contact_id=eq.${contactId}&select=investing_journey_stage,investing_interests,accomplish_next_6_to_12_months&limit=1`,
          { headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` } }
        );
        const profiles = await profileResp.json();
        const profile = profiles?.[0] || null;

        // Fetch last 3 events this contact attended
        const eventResp = await fetch(
          `${SUPABASE_URL}/rest/v1/event_attendance?contact_id=eq.${contactId}&select=event_name&order=attended_at.desc&limit=3`,
          { headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` } }
        );
        const events = await eventResp.json();

        // Fetch most recent voice agent survey to surface previous blockers
        const surveyResp = await fetch(
          `${SUPABASE_URL}/rest/v1/readiness_surveys?contact_id=eq.${contactId}&source=eq.voice_agent&select=answers&order=created_at.desc&limit=1`,
          { headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` } }
        );
        const surveys = await surveyResp.json();

        // Extract all relevant profile fields
        const name = match.full_name;
        const firstName = name?.split(' ')[0] || 'there';
        const status = match.membership_status || '';
        const memberType = match.membership_type || '';
        const isBoard = match.is_board_member;
        const lastEvent = match.last_reia_event || '';
        const stage = profile?.investing_journey_stage || '';
        const strategies = profile?.investing_interests || [];
        const goal = profile?.accomplish_next_6_to_12_months || [];
        const eventNames = Array.isArray(events) ? events.map(e => e.event_name).filter(Boolean) : [];

        // Extract blocker from most recent voice agent survey answers
        let lastBlocker = '';
        if (surveys?.[0]?.answers) {
          try {
            const ans = typeof surveys[0].answers === 'string'
              ? JSON.parse(surveys[0].answers)
              : surveys[0].answers;
            lastBlocker = ans.blocker || '';
          } catch(e) {}
        }

        // Build the profile summary string injected into Claude's context
        // Uses pipe-separated format to stay compact inside the system message
        const profileLines = [
          'MEMBER_PROFILE: FOUND',
          `Name: ${name}`,
          `Membership Status: ${status}`,
          `Membership Type: ${memberType}`,
          `Board Member: ${isBoard ? 'Yes' : 'No'}`,
          stage ? `Investing Stage: ${stage}` : '',
          strategies?.length ? `Strategies: ${Array.isArray(strategies) ? strategies.join(', ') : strategies}` : '',
          goal?.length ? `Goal: ${Array.isArray(goal) ? goal[0] : goal}` : '',
          eventNames.length ? `Events Attended: ${eventNames.join(', ')}` : '',
          lastEvent && !eventNames.length ? `Last Event: ${lastEvent}` : '',
          lastBlocker ? `Last Blocker Mentioned: ${lastBlocker}` : '',
        ].filter(Boolean).join(' | ');

        console.log('Injecting member profile for:', name);

        // Return the profile as a messageResponse — Vapi injects this as a system
        // message into Claude's context window for the next response turn
        const injectedContent = 'MEMBER_PROFILE: FOUND | ' + profileLines +
          ' | This caller is a known Utah REIA member. Greet them by first name ' +
          firstName + ', acknowledge what you know about them, skip the qualifying ' +
          'question, and ask one focused question based on their profile.';

        return res.status(200).json({
          messageResponse: { content: injectedContent }
        });

      } catch(e) {
        // Non-fatal — if member lookup fails mid-call, just continue normally
        console.error('Member lookup error in conversation-update:', e.message);
        return res.status(200).json({ ok: true });
      }
    }

    // =========================================================
    // SKIP all other event types except end-of-call-report
    // =========================================================
    // Vapi sends many event types (speech-update, status-update, etc.)
    // We only process end-of-call-report for post-call sync
    if (eventType !== 'end-of-call-report') {
      return res.status(200).json({ ok: true, skipped: true, eventType });
    }

    console.log('=== END OF CALL REPORT ===');

    // Stage map — defined here so it is available throughout the handler
    const ghlStageMap = {
      'Exploring':              'Exploring / New',
      'exploring':              'Exploring / New',
      'Getting Started':        'Getting Started',
      'getting_started':        'Getting Started',
      'Active Investor':        'Active Investor',
      'active':                 'Active Investor',
      'Experienced Investor':   'Experienced Investor',
      'experienced':            'Experienced Investor',
      'Veteran':                'Veteran / Operator',
      'veteran':                'Veteran / Operator',
      'Veteran / Operator':     'Veteran / Operator',
    };

    // =========================================================
    // DEDUPLICATION — Prevent processing the same call twice
    // Vapi sometimes sends end-of-call-report multiple times
    // Check voice_agent_calls table for existing vapi_call_id
    // =========================================================
    const vapiCallId = payload.message?.call?.id || payload.call?.id || null;

    const _SUPA_URL = process.env.SUPABASE_URL;
    const _SUPA_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;

    if (vapiCallId && _SUPA_URL && _SUPA_KEY) {
      try {
        const dedupResp = await fetch(
          `${_SUPA_URL}/rest/v1/voice_agent_calls?vapi_call_id=eq.${encodeURIComponent(vapiCallId)}&select=id&limit=1`,
          {
            headers: {
              'Content-Type': 'application/json',
              'apikey': _SUPA_KEY,
              'Authorization': `Bearer ${_SUPA_KEY}`
            }
          }
        );
        const existing = await dedupResp.json();
        if (Array.isArray(existing) && existing.length > 0) {
          console.log(`Duplicate end-of-call-report detected for call ${vapiCallId} — skipping`);
          return res.status(200).json({ ok: true, skipped: true, reason: 'duplicate_call_id' });
        }
      } catch(e) {
        console.error('Dedup check error:', e.message);
        // Non-fatal — proceed with processing
      }
    }

    // =========================================================
    // PATH 2: END-OF-CALL-REPORT — Post-call sync pipeline
    // =========================================================

    // --- STEP 1: Extract structured outputs from Vapi ---
    // Vapi structured outputs are keyed by output ID (a UUID), each with { name, result }
    // We convert this to a simple name -> result map for easy access
    // Try all known Vapi payload paths for structured outputs
    const structuredOutputs =
      payload.message?.artifact?.structuredOutputs ||
      payload.artifact?.structuredOutputs ||
      payload.message?.analysis?.structuredOutputs ||
      payload.analysis?.structuredOutputs ||
      {};

    const structured = {};

    // Format 1: { uuid: { name, result } } — original format
    for (const key of Object.keys(structuredOutputs)) {
      const item = structuredOutputs[key];
      if (item?.name && item?.result !== undefined) {
        structured[item.name] = item.result;
      }
    }

    // Format 2: array of { name, result } — newer Vapi format
    if (Object.keys(structured).length === 0 && Array.isArray(structuredOutputs)) {
      for (const item of structuredOutputs) {
        if (item?.name && item?.result !== undefined) {
          structured[item.name] = item.result;
        }
      }
    }

    // Format 3: flat object { callerName: value, ... } — simplest format
    if (Object.keys(structured).length === 0 && payload.message?.artifact) {
      const art = payload.message.artifact;
      const knownFields = ['callerName','callerEmail','callerPhone','profileType','investorStage',
        'strategies','blocker','goals','specificNeed','summary','recommendedNextStep','tier','vendorMatches',
        'toolMatches','educatorMatch','bookingRequired','alreadyTried','handoffChannel',
        'stackSummary','commercialAssetTypes','wantsMentorConnection',
        'wantsProfessionalConnections','wantsOffMarketDeals'];
      for (const field of knownFields) {
        if (art[field] !== undefined) structured[field] = art[field];
      }
    }

    // --- laniCallRecord: spread the one object output into the flat map ---
    // The V2 end-of-call record is a single object structured output
    // (LANI-V2-CALL-RECORD-SPEC). It only counts on a real conversation (>= 4
    // caller messages), so hang-ups and wrong numbers do not save fabricated
    // fields. Spread its fields into `structured` so every existing field read
    // below keeps working, without overwriting a value already present.
    const _recMsgs = payload.message?.artifact?.messages || payload.artifact?.messages || payload.message?.messages || [];
    const _callerMsgs = Array.isArray(_recMsgs) ? _recMsgs.filter(m => m && (m.role === 'user' || m.role === 'customer')).length : null;
    const recordCounts = _callerMsgs == null || _callerMsgs >= 4;
    if (recordCounts) {
      for (const k of Object.keys(structured)) {
        const v = structured[k];
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          for (const [fk, fv] of Object.entries(v)) {
            if (structured[fk] === undefined || structured[fk] === '' || structured[fk] === null) structured[fk] = fv;
          }
        }
      }
    } else {
      console.log('laniCallRecord: object spread skipped (' + _callerMsgs + ' caller messages, need >= 4)');
    }

    // Log full payload structure for debugging
    console.log('Payload keys:', JSON.stringify(Object.keys(payload.message || payload)));
    console.log('Artifact keys:', JSON.stringify(Object.keys(payload.message?.artifact || payload.artifact || {})));
    console.log('Structured data extracted:', JSON.stringify(structured));

    // --- CALL-COMPLETENESS FILTER ---
    // Abrupt, errored, and no-answer calls should NOT fire the GHL workflow (which runs
    // paid steps and sends the follow-up SMS). Only completed, real conversations go
    // through. Gate on a minimum duration AND a clean endedReason. Unknown duration is
    // allowed (do not drop a call just because the timestamp was missing); a too-short
    // call or a bad endedReason is dropped. Threshold is configurable via VOICE_MIN_CALL_SECS.
    const endedReason = String(payload.message?.endedReason || payload.message?.call?.endedReason || '').toLowerCase();
    const _dSecs = Number(payload.message?.durationSeconds);
    const _dMs   = Number(payload.message?.durationMs);
    let _callSecs = null;
    if (Number.isFinite(_dSecs) && _dSecs > 0) _callSecs = _dSecs;
    else if (Number.isFinite(_dMs) && _dMs > 0) _callSecs = _dMs / 1000;
    else {
      const _s = payload.message?.startedAt, _e = payload.message?.endedAt;
      if (_s && _e) { const _d = (new Date(_e) - new Date(_s)) / 1000; if (Number.isFinite(_d)) _callSecs = _d; }
    }
    const MIN_CALL_SECS = parseInt(process.env.VOICE_MIN_CALL_SECS, 10) || 20;
    // endedReasons that mean the call never became a usable conversation (no-answer,
    // voicemail, silence timeout, pipeline errors, forwarded to a human, dropped socket).
    const BAD_ENDED = ['no-answer','did-not-answer','customer-busy','voicemail','silence','error','failed','forwarded','closed-websocket','twilio'];
    const endedBad = BAD_ENDED.some(r => endedReason.includes(r));
    const callComplete = (_callSecs == null || _callSecs >= MIN_CALL_SECS) && !endedBad;
    if (!callComplete) {
      console.log(`CALL FILTER — call not complete (durationSecs=${_callSecs}, endedReason="${endedReason}", min=${MIN_CALL_SECS}); GHL webhook will be skipped`);
    }

    // =========================================================
    // VENDOR ENROLLMENT FORK (Path V)
    // =========================================================
    // A vendor who called in to enroll themselves is a different persona than
    // an investor. They are NOT matched to resources and they must NOT be written
    // to the vendor_resources object automatically. Instead we hold them on the
    // contact record with vendor answers plus a "Vendor Pending Review" tag, and
    // the post-call workflow notifies the team to vet them before promotion.
    //
    // Detection: profileType indicates vendor (and not primarily investor), or the
    // intake tier came back as the vendor enroll tier. profileType is the existing
    // Vapi structured output ("Whether the caller is an investor, vendor, or both"),
    // so we reuse it rather than adding a redundant caller_type output.
    // If this is a vendor, we run the vendor sync and return early so the investor
    // pipeline never touches them.
    const profileTypeRaw = (structured.profileType || structured.profile_type || '').toLowerCase();
    const isVendorCaller =
      structured.tier === 'vendor_enroll' ||
      (/vendor|service provider|provider/.test(profileTypeRaw) && !/investor/.test(profileTypeRaw));

    // A "both" caller is an investor who ALSO enrolled as a vendor on this same call.
    // They must run the investor pipeline (so they get matched + the investor follow-up)
    // AND be put in front of the team for vendor vetting. Detect it from profileType
    // ("both", or vendor+investor together) or from any vendor structured output being
    // filled on a non-vendor call. Used below to (a) keep their vendor fields instead of
    // clearing them and (b) add the vendor answers + review tags to the GHL webhook.
    const vendorOutputsPresent = !!(
      (structured.vendorServiceType || structured.vendor_service_type) ||
      (structured.vendorInvestorTypes || structured.vendor_investor_types) ||
      (structured.vendorMarket || structured.vendor_market) ||
      (structured.vendorReiaConnection || structured.vendor_reia_connection) ||
      (structured.vendorEnrollmentInterest || structured.vendor_enrollment_interest) ||
      (structured.vendorFollowUpPreference || structured.vendor_follow_up_preference)
    );
    const isBothCaller = !isVendorCaller && (
      /both/.test(profileTypeRaw) ||
      (/vendor|service provider|provider/.test(profileTypeRaw) && /investor/.test(profileTypeRaw)) ||
      vendorOutputsPresent
    );

    if (isVendorCaller) {
      console.log('Vendor caller detected — running vendor enrollment fork, skipping investor pipeline');

      const SUPABASE_URL_V = process.env.SUPABASE_URL;
      const SUPABASE_KEY_V = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;
      const GHL_WEBHOOK_URL_V = process.env.GHL_WEBHOOK_URL;

      // Pull the vendor structured outputs. Accept both camelCase and snake_case
      // so this is resilient to however the Vapi outputs get named.
      const vName    = structured.callerName || structured.caller_name || '';
      const vService = structured.vendorServiceType     || structured.vendor_service_type     || '';
      const vTypes   = structured.vendorInvestorTypes   || structured.vendor_investor_types   || '';
      const vMarket  = structured.vendorMarket          || structured.vendor_market          || '';
      const vReia    = structured.vendorReiaConnection  || structured.vendor_reia_connection  || '';
      const vEnroll  = structured.vendorEnrollmentInterest || structured.vendor_enrollment_interest || '';
      const vFollow  = structured.vendorFollowUpPreference  || structured.vendor_follow_up_preference  || '';
      const vSummary = structured.stackSummary || structured.summary || '';

      // Resolve phone the same way the investor path does: structured output,
      // then the preCallPhone variable injected by index.html.
      const variableValuesV = payload.message?.call?.metadata?.variableValues
        || payload.message?.assistant?.variableValues
        || payload.call?.metadata?.variableValues
        || {};
      // Same 10-digit guard as the investor path (bug 657): skip a junk
      // structured phone so the widget's preCallPhone wins.
      const rawVendorPhone = phoneHas10(structured.callerPhone)
        ? structured.callerPhone
        : (phoneHas10(structured.caller_phone)
            ? structured.caller_phone
            : (phoneHas10(variableValuesV.preCallPhone)
                ? variableValuesV.preCallPhone
                : (structured.callerPhone || structured.caller_phone || variableValuesV.preCallPhone || '')));
      const vDigits = rawVendorPhone.replace(/\D/g, '').slice(-10);
      const vPhone = vDigits.length === 10 ? '+1' + vDigits : rawVendorPhone;

      const vNameParts = vName.trim().split(' ');
      const vFirst = vNameParts[0] || '';
      const vLast  = vNameParts.slice(1).join(' ') || '';

      // Skip if we cannot identify the vendor at all.
      if (!vName && !vPhone) {
        console.log('Vendor fork — no name or phone, skipping');
        return res.status(200).json({ ok: true, skipped: true, reason: 'vendor: no contact info' });
      }

      // Cross-door detection: if this vendor has prior investor calls, mark profile as 'Both'.
      let resolvedVendorProfile = 'Vendor';
      if (SUPABASE_URL_V && SUPABASE_KEY_V && vPhone) {
        try {
          const priorVendorResp = await fetch(
            `${SUPABASE_URL_V}/rest/v1/voice_agent_calls?caller_phone=eq.${encodeURIComponent(vPhone)}&select=profile_type&order=created_at.desc&limit=10`,
            {
              headers: {
                'Content-Type': 'application/json',
                'apikey': SUPABASE_KEY_V,
                'Authorization': 'Bearer ' + SUPABASE_KEY_V
              }
            }
          );
          const priorVendorRows = await priorVendorResp.json();
          if (Array.isArray(priorVendorRows)) {
            const priorVendorTypes = priorVendorRows.map(r => (r.profile_type || '').toLowerCase());
            const hadInvestorBefore = priorVendorTypes.some(t => t === 'investor' || t.includes('investor') || t === 'both');
            if (hadInvestorBefore) resolvedVendorProfile = 'Both';
          }
        } catch(e) {
          console.error('Cross-door check error (vendor fork):', e.message);
        }
      }
      console.log('Vendor profile resolved:', resolvedVendorProfile);

      // Send to the GHL inbound webhook so the post-call workflow fires.
      // The "Vendor Pending Review" tag is what the workflow branches on to send
      // the internal team notification. va-vendor-enroll is a stable machine tag.
      let ghlRespV;
      try {
        if (GHL_WEBHOOK_URL_V && callComplete) {
          ghlRespV = await fetch(GHL_WEBHOOK_URL_V, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              firstName: vFirst,
              lastName: vLast,
              phone: vPhone,
              // Call metadata for the workflow-level completeness filter (backup)
              endedReason,
              callDurationSecs: _callSecs,
              // Flat fields for {{inboundWebhookRequest.*}} use in the workflow
              profileType: resolvedVendorProfile,
              vendorServiceType: vService,
              vendorInvestorTypes: vTypes,
              vendorMarket: vMarket,
              vendorReiaConnection: vReia,
              vendorEnrollmentInterest: vEnroll,
              vendorFollowUpPreference: vFollow,
              vendorSummary: vSummary.slice(0, 500),
              tags: [
                'Voice Agent Lead',
                'voice-agent-call-complete',
                'Vendor Pending Review',
                'va-vendor-enroll'
              ].filter(Boolean)
            })
          });
          console.log('Vendor GHL webhook sent:', ghlRespV.status);
        } else {
          console.log('Vendor fork — skipping webhook', GHL_WEBHOOK_URL_V ? '(incomplete/abrupt call)' : '(GHL_WEBHOOK_URL not set)');
        }
      } catch (e) {
        console.error('Vendor GHL webhook error:', e.message);
      }

      // Vendor custom fields are written by the GHL workflow, not here.
      // The workflow's Update Contact Field step maps every vendorServiceType,
      // vendorInvestorTypes, vendorMarket, vendorReiaConnection,
      // vendorEnrollmentInterest, vendorFollowUpPreference and vendorSummary
      // value from {{inboundWebhookRequest.*}} in the webhook payload above.
      //
      // We deliberately do NOT write them via the v2 API here. Most vendors are
      // brand new, so they do not exist in Supabase or GHL yet — the workflow's
      // Contact Not Found branch creates them ~30s after this webhook fires. Any
      // timed lookup from this function races that creation and fails ("contact
      // not found"). The workflow creates the contact and writes the fields in
      // the correct order with no race. These fields are all TEXT, so workflow
      // variables can set them (unlike SINGLE_OPTIONS/MULTIPLE_OPTIONS fields).


      // 870: link the vendor call to its GHL contact when the caller is already
      // known. Most vendors are brand new (not in the mirror yet — the workflow
      // creates them ~30s later), so this mostly stamps returning/"Both" callers;
      // the nightly backfill cron links the rest once the mirror catches up.
      let vContactId = null, vGhlContactId = null;
      if (SUPABASE_URL_V && SUPABASE_KEY_V && vDigits && vDigits.length === 10) {
        try {
          const vgRows = await fetch(
            `${SUPABASE_URL_V}/rest/v1/contacts?select=id,ghl_contact_id,phone&ghl_contact_id=not.is.null&limit=5000`,
            { headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_KEY_V, 'Authorization': 'Bearer ' + SUPABASE_KEY_V } }
          ).then(r => r.json()).catch(() => []);
          if (Array.isArray(vgRows)) {
            const vgMatch = vgRows.find(c => c.phone && c.phone.replace(/\D/g, '').slice(-10) === vDigits);
            if (vgMatch) { vContactId = vgMatch.id; vGhlContactId = vgMatch.ghl_contact_id || null; }
          }
          if (vGhlContactId) console.log('870: linked vendor call to ghl_contact_id', vGhlContactId);
        } catch(e) {
          console.error('870 vendor ghl_contact_id resolve error:', e.message);
        }
      }

      // Record the vendor call in voice_agent_calls, tagged as a vendor call.
      try {
        if (SUPABASE_URL_V && SUPABASE_KEY_V) {
          // Vapi puts startedAt/endedAt/durationSeconds directly on
          // payload.message for the end-of-call-report, NOT under .call, which
          // is why call_duration_secs came back null. Prefer Vapi's own
          // durationSeconds, then durationMs, then compute from the timestamps.
          // The .call.* paths stay as a last-resort fallback for older shapes.
          const msgV = payload.message || {};
          const startedAtV = msgV.startedAt || payload.message?.call?.startedAt || payload.call?.startedAt || null;
          const endedAtV   = msgV.endedAt   || payload.message?.call?.endedAt   || payload.call?.endedAt   || null;
          const dSecsV = Number(msgV.durationSeconds);
          const dMsV   = Number(msgV.durationMs);
          let durationV = null;
          if (Number.isFinite(dSecsV) && dSecsV > 0) {
            durationV = Math.round(dSecsV);
          } else if (Number.isFinite(dMsV) && dMsV > 0) {
            durationV = Math.round(dMsV / 1000);
          } else if (startedAtV && endedAtV) {
            const s = Math.round((new Date(endedAtV) - new Date(startedAtV)) / 1000);
            durationV = Number.isFinite(s) ? s : null;
          }
          await fetch(SUPABASE_URL_V + '/rest/v1/voice_agent_calls', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'apikey': SUPABASE_KEY_V,
              'Authorization': 'Bearer ' + SUPABASE_KEY_V,
              'Prefer': 'return=minimal'
            },
            body: JSON.stringify({
              caller_name: vName,
              caller_phone: vPhone,
              contact_id: vContactId,          // 870
              ghl_contact_id: vGhlContactId,   // 870
              profile_type: resolvedVendorProfile,
              path: 'V',
              tier: 'vendor_enroll',
              summary: vSummary,
              stack_summary: vSummary,
              vapi_call_id: vapiCallId,
              call_duration_secs: durationV,
              ended_reason: endedReason || null,   // 912: completion signal for recall
              follow_up_group: 'vendor',           // 1086: vendors route through the vetting gate, no caller check-in
              check_in_message: null,              // 1086
              next_needs: null,                    // 1086
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            })
          });
          console.log('Vendor call history written for:', vName);
        }
      } catch (e) {
        console.error('Vendor call history write error:', e.message);
      }

      // Return early. The investor pipeline below must not run for a vendor.
      return res.status(200).json({
        ok: true,
        vendor: true,
        ghlStatus: typeof ghlRespV !== 'undefined' ? ghlRespV.status : 'no_webhook'
      });
    }

    // --- STEP 2: Extract all caller data from structured outputs ---
    // These field names must exactly match the structured output names in Vapi

    const callerName    = structured.callerName    || '';
    const callerEmail   = structured.callerEmail   || '';
    const profileType   = structured.profileType   || 'Investor';
    const investorStage = structured.investorStage || '';
    const strategies    = structured.strategies    || '';
    const blocker       = structured.blocker       || '';
    const dealCountRaw    = structured.dealCount    || '';
    const dealCountParsed = parseDealCount(dealCountRaw);
    const goals         = structured.goals         || '';
    const specificNeed  = structured.specificNeed  || '';
    const summary       = structured.summary       || '';
    const recommendedNextStep = structured.recommendedNextStep || '';

    // Format phone as (XXX) XXX-XXXX for GHL compatibility
    // Vapi structured outputs return phone as raw digits e.g. 8082190555
    // GHL's Find Contact step matches on formatted phone e.g. (808) 219-0555
    // Format phone as E.164 (+1XXXXXXXXXX) — this is how GHL stores all US phones
    // GHL Find Contact step matches on +18082190555 not (808) 219-0555
    //
    // callerPhone comes from the structured output — captured when agent asks for phone during intake
    // preCallPhone comes from index.html variable injection — captured from the widget before the call
    // For returning members, the agent skips intake so callerPhone is empty.
    // We fall back to preCallPhone in that case.
    //
    // Variable values are available at payload.message?.call?.metadata or
    // payload.call?.metadata or payload.message?.assistant?.variableValues
    const variableValues = payload.message?.call?.metadata?.variableValues
      || payload.message?.assistant?.variableValues
      || payload.call?.metadata?.variableValues
      || {};

    // Prefer the first source that actually carries 10 digits, so a junk
    // structured.callerPhone (e.g. "<UNKNOWN>") can no longer shut out the
    // real preCallPhone (bug 657). Falls back to the old order only when no
    // source has a full number, so nothing valid is ever dropped.
    const rawCallerPhone = phoneHas10(structured.callerPhone)
      ? structured.callerPhone
      : (phoneHas10(variableValues.preCallPhone)
          ? variableValues.preCallPhone
          : (structured.callerPhone || variableValues.preCallPhone || ''));
    const callerPhoneDigits = rawCallerPhone.replace(/\D/g, '').slice(-10);
    const callerPhone = callerPhoneDigits.length === 10
      ? '+1' + callerPhoneDigits
      : rawCallerPhone;

    // Final fallback — extract CALLER_PHONE from the system prompt liveContext
    // liveContext is injected by index.html and always contains CALLER_PHONE: XXXXXXXXXX
    // when a returning member was recognized pre-call
    let phoneFromContext = '';
    try {
      const messages = payload.message?.artifact?.transcript || '';
      const systemPrompt = payload.message?.call?.systemPrompt
        || payload.message?.assistant?.model?.messages?.[0]?.content
        || '';
      const phoneMatch = systemPrompt.match(/CALLER_PHONE:\s*([\d\s\-\(\)\+]+)/);
      if (phoneMatch) {
        phoneFromContext = phoneMatch[1].trim();
      }
    } catch(e) {}

    // Apply context phone if structured and variable sources are both empty
    const finalRawPhone = phoneHas10(structured.callerPhone)
      ? structured.callerPhone
      : (phoneHas10(variableValues.preCallPhone)
          ? variableValues.preCallPhone
          : (phoneHas10(phoneFromContext)
              ? phoneFromContext
              : (structured.callerPhone || variableValues.preCallPhone || phoneFromContext || '')));

    const finalDigits = finalRawPhone.replace(/\D/g, '').slice(-10);
    const resolvedPhone = finalDigits.length === 10
      ? '+1' + finalDigits
      : callerPhone; // keep original if no better source found

    // Override callerPhone with the resolved value if it was empty
    if (!structured.callerPhone && resolvedPhone) {
      console.log('callerPhone was empty — resolved from fallback:', resolvedPhone);
    }

    // Use resolved phone going forward
    const effectivePhone = resolvedPhone || callerPhone;

    // --- RESOURCE STACK (cached by find_resources, keyed by vapi_call_id) ---
    // find_resources cached the exact matches it delivered on this call
    // (voice_agent_stack_links): the SMS block, the educator, and every matched
    // item with its id. Read first, so the vendor lookup below can use the exact
    // matched partner instead of a structured output that often does not emit
    // (2026-11-23: vendorMatches was empty on all three test calls).
    let stackLinks = '';
    let stackEducatorName = '';
    let stackEducatorUrl = '';
    let stackItems = [];
    if (vapiCallId && process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY) {
      try {
        const linkResp = await fetch(
          `${process.env.SUPABASE_URL}/rest/v1/voice_agent_stack_links?vapi_call_id=eq.${encodeURIComponent(vapiCallId)}&select=sms_links,links,educator_name,educator_url&limit=1`,
          {
            headers: {
              'Content-Type': 'application/json',
              'apikey': process.env.SUPABASE_SERVICE_KEY,
              'Authorization': `Bearer ${process.env.SUPABASE_SERVICE_KEY}`
            }
          }
        );
        const linkData = await linkResp.json();
        if (Array.isArray(linkData) && linkData[0]) {
          stackLinks        = linkData[0].sms_links     || '';
          stackEducatorName = linkData[0].educator_name || '';
          stackEducatorUrl  = linkData[0].educator_url  || '';
          stackItems        = Array.isArray(linkData[0].links) ? linkData[0].links : [];
        }
        console.log('Resource stack resolved — links:', stackLinks ? stackLinks.length + ' chars' : 'none',
          '| educator:', stackEducatorName || 'none');
      } catch(e) {
        console.error('Stack lookup error:', e.message);
      }
    }
    // Partners actually delivered on this call, deduped by record id.
    const stackVendors = [];
    for (const m of stackItems) {
      if (m && m.type === 'vendor' && m.status === 'ok' && m.id && !stackVendors.some(x => x.id === m.id)) stackVendors.push(m);
    }
    // What was delivered (stack) wins over what Lani's structured output says.
    const vendorMatchesResolved = stackVendors.map(v => v.name).join(', ') || structured.vendorMatches || '';

    // --- VENDOR LOOKUP: fetch vendor contact for two-sided warm intro ---
    // Prefer the exact partner find_resources delivered (by GHL record id).
    // Fall back to the vendorMatches structured output (first-word name search).
    let vendorPhone = '';
    let vendorEmail = '';
    let vendorWebsite = '';
    let vendorName = '';
    let vendorCompany = '';
    const matchedVendorName = stackVendors[0] ? stackVendors[0].name : (structured.vendorMatches ? structured.vendorMatches.split(',')[0].trim() : '');

    if (matchedVendorName && process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY) {
      try {
        const supaHeaders = {
          'Content-Type': 'application/json',
          'apikey': process.env.SUPABASE_SERVICE_KEY,
          'Authorization': `Bearer ${process.env.SUPABASE_SERVICE_KEY}`
        };
        // ghl_vendor_resources (synced from GHL custom objects) is the source of truth.
        const vendorSelect = 'select=company_name,company_phone,company_email,company_website';
        const byId = stackVendors[0] && stackVendors[0].id;
        const vendorUrl = byId
          ? `${process.env.SUPABASE_URL}/rest/v1/ghl_vendor_resources?${vendorSelect}&ghl_record_id=eq.${encodeURIComponent(stackVendors[0].id)}&limit=1`
          : `${process.env.SUPABASE_URL}/rest/v1/ghl_vendor_resources?${vendorSelect}&company_name=ilike.*${encodeURIComponent(matchedVendorName.split(' ')[0])}*&is_active=eq.true&limit=1`;
        const vendorResp = await fetch(vendorUrl, { headers: supaHeaders });
        const vendorData = await vendorResp.json();

        if (Array.isArray(vendorData) && vendorData.length > 0) {
          const vendor = vendorData[0];
          vendorName = vendor.company_name || matchedVendorName;
          vendorCompany = vendor.company_name || matchedVendorName;
          vendorPhone = vendor.company_phone || '';
          vendorEmail = vendor.company_email || '';
          vendorWebsite = vendor.company_website || '';

          // Format vendor phone as E.164 for GHL SMS delivery
          const vendorDigits = vendorPhone.replace(/\D/g, '').slice(-10);
          if (vendorDigits.length === 10) {
            vendorPhone = '+1' + vendorDigits;
          }

          console.log('Vendor found for warm intro:', vendorCompany, '| phone:', vendorPhone, byId ? '(by record id)' : '(by name)');
        } else {
          console.log('No vendor found in Supabase for:', matchedVendorName);
        }
      } catch(e) {
        console.error('Vendor lookup error:', e.message);
      }
    }

    // --- EDUCATOR BOOKING ---
    // An educator counts as recommended if the delivered stack contained one
    // (reliable) or the educatorMatch structured output named one. Prefer the
    // cached booking URL, then the structured output, then a Supabase lookup by
    // name (ghl_educators_mentors is the source of truth for booking URLs).
    const matchedEducatorName = structured.educatorMatch || stackEducatorName || '';
    let educatorBookingUrl = structured.bookingUrl || stackEducatorUrl || '';

    if (matchedEducatorName && !educatorBookingUrl && process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY) {
      try {
        const firstWord = encodeURIComponent(matchedEducatorName.split(' ')[0]);
        const eduResp = await fetch(
          `${process.env.SUPABASE_URL}/rest/v1/ghl_educators_mentors?select=educators_url,educators_name&educators_name=ilike.*${firstWord}*&is_active=eq.true&limit=1`,
          {
            headers: {
              'Content-Type': 'application/json',
              'apikey': process.env.SUPABASE_SERVICE_KEY,
              'Authorization': `Bearer ${process.env.SUPABASE_SERVICE_KEY}`
            }
          }
        );
        const eduData = await eduResp.json();
        if (Array.isArray(eduData) && eduData.length > 0 && eduData[0].educators_url) {
          educatorBookingUrl = eduData[0].educators_url;
          console.log('Educator booking URL resolved:', educatorBookingUrl);
        }
      } catch(e) {
        console.error('Educator booking URL lookup error:', e.message);
      }
    }

    // bookingRequired: true when an educator was recommended (the caller who
    // accepts the stack is accepting the educator with it) OR the structured
    // output explicitly asked for a booking. Derived here so it no longer
    // depends on structured.bookingRequired emitting.
    const bookingRequired =
      (structured.bookingRequired === 'true' || structured.bookingRequired === true || !!matchedEducatorName)
        ? 'true' : 'false';
    console.log('Booking required:', bookingRequired,
      '| educator:', matchedEducatorName || 'none',
      '| booking url:', educatorBookingUrl || 'none');

    console.log('Phone sources — structured:', structured.callerPhone,
      '| preCallPhone:', variableValues.preCallPhone,
      '| fromContext:', phoneFromContext,
      '| final:', effectivePhone);

    console.log('Extracted — name:', callerName, '| phone:', callerPhone, '| stage:', investorStage);

    // Skip sync entirely if we have no way to identify the contact
    if (!callerName && !effectivePhone) {
      console.log('No contact info — skipping GHL sync');
      return res.status(200).json({ ok: true, skipped: true, reason: 'no contact info' });
    }

    // Convert strategies to a clean array. Vapi returns a comma-separated string;
    // GHL and Supabase expect an array. sanitizeStrategies drops any prose Lani
    // folded into this field (bug 698) so junk never reaches voice_agent_calls,
    // the investor profile, or the roadmap's primary-strategy input.
    // Short-call guess guard (Dec 11 daily review): on calls under a minute,
    // drop any strategy the caller never hinted at in their own words, so a
    // topic Lani merely raised does not persist and get recited next call.
    const strategyTranscript = String(payload.message?.artifact?.transcript || payload.message?.transcript || payload.artifact?.transcript || '');
    const strategiesArray = filterShortCallStrategies(
      sanitizeStrategies(strategies),
      { callDurationSecs: callDurationSecsFromPayload(payload), transcript: strategyTranscript }
    );

    // Canonicalize whatever strategy wording Lani extracted to the EXACT GHL
    // "What type of investing are you most interested in?" option VALUES (keys)
    // of the Investing Interests picklist (Chris 2026-10-21). GHL matches a
    // dropdown write on the value/key, not the display label. Falls back to the
    // raw text if nothing matches.
    const INVESTING_INTEREST_OPTIONS = [
      ['buy__hold__rentals', /buy.*hold/], ['brrrr', /brrrr/], ['commercial', /commercial/],
      ['creative_financing', /creative/], ['development', /develop/], ['fix__flip', /fix|flip/],
      ['house_hacking', /house.*hack/], ['land__entitlement', /land|entitlement/],
      ['midterm__coliving_rentals', /mid.?term|co.?living/], ['notes__lending', /note|lending/],
      ['outofstate_investing', /out.?of.?state/], ['passive_investments', /passive/],
      ['raising_capital', /rais|capital/], ['short_term_rental', /short.?term|airbnb|\bstr\b/],
      ['syndication__funds', /syndicat|fund/], ['tax_deeds_and_liens', /tax.?deed|lien/],
      ['wholesaling', /wholesal/], ['not_sure_yet__im_here_to_learn', /not.?sure|here to learn|learning|explor/]
    ];
    const canonicalInterest = (s) => { const t = String(s || '').toLowerCase(); for (const [v, re] of INVESTING_INTEREST_OPTIONS) if (re.test(t)) return v; return ''; };
    const investingInterestsLabels = [...new Set(strategiesArray.map(canonicalInterest).filter(Boolean))];

    // 539 guard: look up the established name for this phone/email BEFORE we
    // build the GHL webhook payload, so a misheard voice last name cannot rename
    // an existing contact. Fail-open: any miss or error leaves establishedName
    // empty, so trustedName falls back to the raw voice name (current behavior).
    let establishedName = '';
    {
      const SB_URL = process.env.SUPABASE_URL;
      const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
      if (SB_URL && SB_KEY && (callerPhoneDigits || callerEmail)) {
        try {
          const estResp = await fetch(
            `${SB_URL}/rest/v1/contacts?select=full_name,phone,email&limit=5000`,
            { headers: { 'Content-Type': 'application/json', 'apikey': SB_KEY, 'Authorization': `Bearer ${SB_KEY}` } }
          );
          const estRows = await estResp.json();
          if (Array.isArray(estRows)) {
            const m = estRows.find(c =>
              (callerPhoneDigits && c.phone && c.phone.replace(/\D/g, '').slice(-10) === callerPhoneDigits) ||
              (callerEmail && c.email && String(c.email).toLowerCase() === callerEmail.toLowerCase()));
            if (m) establishedName = String(m.full_name || '').trim();
          }
        } catch (e) {
          console.error('539 established-name lookup error:', e.message);
        }
      }
    }
    // trustedName keeps the established name unless the voice name safely enriches
    // it (see pickTrustedName). All contact-name writes below use this, not the
    // raw callerName, so a misheard last name never overwrites a known contact.
    const trustedName = pickTrustedName(establishedName, callerName);
    if (trustedName !== String(callerName || '').trim() && establishedName) {
      console.log('539 guard: kept established name', JSON.stringify(establishedName), 'over voice name', JSON.stringify(callerName));
    }

    // Split full name into first and last for GHL
    const nameParts = trustedName.trim().split(' ');
    const firstName = nameParts[0] || '';
    const lastName  = nameParts.slice(1).join(' ') || '';

    // --- STEP 3: Build GHL webhook payload ---
    // This payload is sent to the GHL inbound webhook which triggers
    // the "Utah REIA Voice Agent Lead" workflow.
    // All fields are accessible in GHL workflow steps as {{inboundWebhookRequest.fieldName}}
    // SINGLE_OPTIONS and MULTIPLE_OPTIONS custom fields cannot be set via webhook variables
    // — those require the GHL v2 API update below (STEP 5)
    // noMatch comes directly from Vapi structured output
    // Falls back to inferring from absence of matches if structured output not set
    // isNoMatch — only true when genuinely no resources were found
    // Check structured outputs AND stackSummary as a safety net
    const hasVendors   = vendorMatchesResolved.length > 0;
    const hasEducator  = matchedEducatorName && matchedEducatorName.trim().length > 2;
    const hasTools     = structured.toolMatches && structured.toolMatches.length > 0;
    const hasStack     = structured.stackSummary && structured.stackSummary.trim().length > 20 &&
                         !structured.stackSummary.toLowerCase().includes('no recommendation') &&
                         !structured.stackSummary.toLowerCase().includes('ended before');
    const hasAnyMatch  = hasVendors || hasEducator || hasTools || hasStack;

    const isNoMatch = structured.noMatch === 'true' || structured.noMatch === true
      ? true
      : structured.noMatch === 'false'
        ? false
        : !hasAnyMatch; // only infer no-match when absolutely nothing was found
    const ghlPayload = {
      firstName,
      lastName,
      email:  callerEmail || '',
      phone:  effectivePhone,   // Formatted as E.164 e.g. +18082190555 — matches GHL storage format

      // Call metadata — lets the Voice Agent Lead workflow re-check call completeness
      // as a visible backup to the code gate above (webhook only fires for complete calls).
      endedReason,
      callDurationSecs: _callSecs,

      // Flat fields accessible in GHL workflow as {{inboundWebhookRequest.*}}
      // These must be top-level keys — nested fields like customFields[] are NOT
      // accessible via {{inboundWebhookRequest.*}} variables in GHL workflow steps
      investorStage,
      // Append booking URL to stack summary if educator was matched
      // This ensures the URL always appears in the SMS even if Claude omitted it
      stackSummary: (() => {
        let s = (structured.stackSummary || summary || '').slice(0, 300);
        const bookingUrl = educatorBookingUrl || structured.bookingUrl || '';
        const educatorName = matchedEducatorName || '';
        // Append the educator booking URL only if it is not already carried by
        // the cached stack links below (avoids listing it twice).
        const bookingInLinks = bookingUrl && stackLinks.includes(bookingUrl);
        if (bookingUrl && s && !s.includes(bookingUrl) && !bookingInLinks) {
          s = s + (educatorName ? ' Book ' + educatorName + ': ' : ' Book here: ') + bookingUrl;
        }
        // Fold in the real resource links captured during the call so the SMS
        // delivers on Lani's "I will include the link in your follow-up message".
        if (stackLinks) {
          s = s + '\n\n' + stackLinks;
        }
        return s.slice(0, 900); // multi-segment SMS is fine; links must survive
      })(),
      alreadyTried:   structured.alreadyTried  || '',
      vendorMatches:  vendorMatchesResolved,
      toolMatches:    structured.toolMatches   || '',
      educatorMatch:  matchedEducatorName  || '',
      eventMatch:     structured.eventMatch     || '',
      bookingUrl:     educatorBookingUrl || structured.bookingUrl || '', // resolved from Supabase or structured output

      // ---- INVESTOR QUESTIONNAIRE TEXT FIELDS ----
      // These populate the same fields the GHL web form collects
      // Sent as top-level keys so GHL workflow can write them via Update Contact Field
      investorStageLabel: ghlStageMap[investorStage] || investorStage || '',
      investingInterests: investingInterestsLabels.join(', ') || strategiesArray.join(', ') || '',
      accomplishNext12:   goals || '',
      fundingNeeds:       blocker === 'capital' ? 'Private Money / Hard Money' : '',
      dealNeeds:          blocker === 'deals' ? 'Off Market Deals' : '',
      teamNeeds:          (blocker === 'team' || blocker === 'contractors') ? 'Contractors' : '',
      wantsMentor:        bookingRequired === 'true' ? 'Yes' : '',
      wantsProfessionals: vendorMatchesResolved ? 'Yes' : '',
      handoffChannel: structured.handoffChannel || 'sms',
      tier:           structured.tier           || '1_info',

      // ── INVESTOR QUESTIONNAIRE FIELDS ────────────────────────────────────
      // Populated from voice agent conversation — mirrors the GHL intake form
      // so the investor profile is complete whether they called or filled the form
      investingJourney:   ghlStageMap[investorStage] || investorStage || '',
      investingInterests: investingInterestsLabels.slice(0, 3).join(', ') || strategiesArray.slice(0, 3).join(', ') || '',
      accomplish6to12:    goals || '',
      whatDescribesYou:   profileType || '',
      wantsMentor:        bookingRequired === 'true' ? 'Yes' : '',
      wantsProfessionals: vendorMatchesResolved ? 'Yes' : '',

      // Vendor warm intro fields — used by GHL workflow to send parallel SMS to vendor
      // vendorPhone is the matched vendor's phone number from Supabase vendor_profiles
      // vendorName and vendorCompany identify the vendor in the workflow
      vendorPhone:    vendorPhone,
      vendorEmail:    vendorEmail,
      vendorWebsite:  vendorWebsite,
      vendorName:     vendorName,
      vendorCompany:  vendorCompany,
      strategies: strategiesArray.join(', '),
      blocker,
      goals,
      summary,
      recommendedNextStep,
      profileType,
      noMatch:         isNoMatch ? 'true' : 'false',
      bookingRequired: bookingRequired,
      tier:            structured.tier            || '1_info',

      // Tags applied to the contact in GHL
      // voice-agent-call-complete triggers the post-call workflow
      // va-booking-required and va-vendor-matched removed — workflow checks custom fields directly
      // va-no-match fires when the agent could not find matching resources for the caller
      tags: [
        'Voice Agent Lead',
        'voice-agent-call-complete',
        isNoMatch ? 'va-no-match' : null,
        structured.tier         ? 'VA Tier: ' + structured.tier              : null,
        matchedEducatorName ? 'VA Educator: ' + matchedEducatorName : null,
        // va-vendor-matched tag removed — workflow now checks Voice Agent Vendor Matches field directly
        investorStage           ? 'Stage: ' + investorStage                  : null,
        blocker                 ? 'Blocker: ' + blocker                      : null,
        ...strategiesArray.map(s => 'Strategy: ' + s)
      ].filter(Boolean),

      // GHL custom fields — set via webhook payload (TEXT and LARGE_TEXT types only)
      // SINGLE_OPTIONS and MULTIPLE_OPTIONS fields are set via GHL v2 API in STEP 5
      customFields: [
        // Existing investor profile fields
        { id: 'swDtahR8SAnG4S34s2a6', field_value: investorStage },              // Investor Stage (text)
        { id: 'hf9VEhcVwgyNXP3qbzsA', field_value: strategiesArray },             // Strategies (multi)
        { id: 't150aKjUz1KvU183CtJw', field_value: goals ? [goals] : [] },        // Goals (multi)
        { id: 'mTmRVbyZKGqVXqHvhsX6', field_value: profileType },                 // Profile Type (text)
        { id: 'TCCSXzunxUqJme5YtGSr', field_value: (specificNeed ? 'Looking for: ' + specificNeed + '\n\n' : '') + summary + (recommendedNextStep ? '\n\nNext step: ' + recommendedNextStep : '') }, // Summary — leads with the caller's request so no-match follow-ups know what they wanted

        // Voice Agent TEXT mirrors of stage/strategy/blocker/goals (created 2026-08-10).
        // The OPTIONS fields above do not reliably receive webhook payloads (see CLAUDE.md),
        // so notifications and the no-match email read these plain-TEXT copies instead.
        { id: 'aDVV6scvxwgNpVfxZBdF', field_value: investorStage || '' },                   // Voice Agent Stage
        { id: 'k70F9VKKJgAomVmH9UtK', field_value: strategiesArray.join(', ') },            // Voice Agent Strategy
        { id: 'z3J5CK0u9nF7b3RJhNjt', field_value: blocker || '' },                         // Voice Agent Blocker
        { id: 'IW31RqB9Q2nc8IoXIpyM', field_value: goals || '' },                           // Voice Agent Goals

        // New voice agent routing fields (created May 26 2026)
        { id: 'pqEFatxBgBKsS8dvY37S', field_value: structured.alreadyTried  || '' },  // Already Tried
        { id: 'QKOAN0pyMa2IkeGVAF9f', field_value: structured.stackSummary  || summary || '' }, // Stack Summary
        { id: 'Ed5YpSfkVwceWfnuDK8M', field_value: structured.tier          || '1_info' },      // Routing Tier
        { id: '192I9uLeuO0eFLRE9VLq', field_value: vendorMatchesResolved },  // Vendor Matches
        { id: 'gWwvq2pv8P6jcSGOZKa8', field_value: structured.toolMatches   || '' },  // Tool Matches
        { id: 's6q99vaJ472SDrn3lKfS', field_value: structured.eventMatch     || '' },  // Event Match
        { id: 'A6oIIJNzdW2MdVTYX9I5', field_value: matchedEducatorName  || '' },  // Educator Match
        { id: 'OuoM1zSW9cwlMxpceERy', field_value: bookingRequired },     // Booking Required
        { id: 'stkOiKKMZh2H1EEBb47z', field_value: educatorBookingUrl || structured.bookingUrl || '' }, // Booking URL — resolved from Supabase
        { id: '6VsempNA8BBF65gPShrQ', field_value: structured.handoffChannel  || 'sms' }, // Handoff Channel
        { id: '4fpADU1aLMIF5GMW85bo', field_value: 'unknown' },                        // Vendor Contacted (default)
        { id: 'XLTxDRmto8uDjYhkeEsq', field_value: isNoMatch ? 'true' : 'false' },     // Voice Agent No Match

        // Blocker-specific pipeline stage fields — only set the matching one
        blocker === 'capital'     ? { id: 'A6d3LiW4tm4sRYgKkexW', field_value: ['Needs funding / capital'] } : null,
        blocker === 'deals'       ? { id: 'xRQGkFLJLgH0L3RQUxKF', field_value: ['Looking for deals'] }       : null,
        blocker === 'team'        ? { id: 'oiMoxdyO8wHRWl8ECyug', field_value: ['Needs team / vendors'] }    : null,
        blocker === 'education'   ? { id: 'cXLx5ddIl6enzdedkmfe', field_value: ['Needs education'] }         : null,
        blocker === 'connections' ? { id: 'q9gTLJDiYuEjx0ofOBkF', field_value: ['Looking for peer connections'] } : null,
      ].filter(Boolean)
    };

    // Both-caller: carry the caller's own vendor-enrollment answers and the vendor
    // review tags on the SAME investor webhook, so the GHL workflow runs the investor
    // follow-up AND notifies the team to vet them as a vendor. Keys match the vendor
    // fork payload so the workflow reads them the same way. (Bug: both vendor+investor
    // callers were sent down the investor-only path and lost their vendor details.)
    if (isBothCaller) {
      ghlPayload.profileType = 'Both';
      ghlPayload.whatDescribesYou = 'Both';
      ghlPayload.vendorServiceType        = structured.vendorServiceType        || structured.vendor_service_type        || '';
      ghlPayload.vendorInvestorTypes      = structured.vendorInvestorTypes      || structured.vendor_investor_types      || '';
      ghlPayload.vendorMarket             = structured.vendorMarket             || structured.vendor_market             || '';
      ghlPayload.vendorReiaConnection     = structured.vendorReiaConnection     || structured.vendor_reia_connection     || '';
      ghlPayload.vendorEnrollmentInterest = structured.vendorEnrollmentInterest || structured.vendor_enrollment_interest || '';
      ghlPayload.vendorFollowUpPreference = structured.vendorFollowUpPreference || structured.vendor_follow_up_preference || '';
      ghlPayload.vendorSummary            = (structured.stackSummary || summary || '').slice(0, 500);
      for (const t of ['Vendor Pending Review', 'va-vendor-enroll']) {
        if (!ghlPayload.tags.includes(t)) ghlPayload.tags.push(t);
      }
      console.log('Both caller - added vendor fields + Vendor Pending Review/va-vendor-enroll tags to investor payload');
    }

    // --- Personalized 7-day check-in (hybrid, see docs/lani-v2/LANI-V2-FOLLOW-UP-SPEC.md) ---
    // Compose the check-in message now, from this call's own recommendation, and hand it to
    // GHL. A GHL workflow waits 7 days then sends this string verbatim (it writes it to the
    // "Voice Agent Checkin Message" TEXT field from the webhook payload). Only complete calls
    // that got a real recommendation are queued (callComplete already gated the webhook, so a
    // no-match or abrupt call never reaches here with hasAnyMatch true). va-checkin-queued is
    // the workflow's entry condition.
    // NOTE: the wording below is a PLACEHOLDER. Final copy is Harmonie's (chat 5). The field +
    // 7-day wait/send step are built in GHL (David), so this is inert until that exists.
    const checkinRec = String(recommendedNextStep || '').trim();
    if (hasAnyMatch && checkinRec) {
      const checkinFirst = firstName || String(callerName || '').trim().split(/\s+/)[0] || 'there';
      const checkinSituation = String(strategiesArray[0] || blocker || investorStage || 'your investing goals').trim();
      ghlPayload.checkinMessage =
        'Aloha ' + checkinFirst + ', it is Lani at Utah REIA. When we spoke you were focused on '
        + checkinSituation + ', and I suggested ' + checkinRec
        + '. How did that go? Reply here and I can point you to the next step.';
      if (!ghlPayload.tags.includes('va-checkin-queued')) ghlPayload.tags.push('va-checkin-queued');
      console.log('7-day check-in queued for', checkinFirst);
    }

    console.log('GHL payload:', JSON.stringify(ghlPayload));

    // --- STEP 4: Send payload to GHL inbound webhook ---
    // This triggers the "Utah REIA Voice Agent Lead" GHL workflow
    // The workflow handles: contact lookup, tagging, stage branching, SMS sending
    let ghlResp;
    const GHL_WEBHOOK = process.env.GHL_WEBHOOK_URL;
    if (!GHL_WEBHOOK) {
      console.log('GHL_WEBHOOK_URL not set — skipping GHL webhook send');
    } else if (!callComplete) {
      console.log('CALL FILTER — skipping GHL webhook: incomplete/abrupt call');
    } else {
      ghlResp = await fetch(GHL_WEBHOOK, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ghlPayload)
      });
      const ghlBody = await ghlResp.text();
      console.log('GHL sync status:', ghlResp.status, ghlBody.substring(0, 200));
    }

    // --- STEP 5: Supabase contact and investor profile upsert ---
    // Update or create the contact record in Supabase, then upsert investor profile
    // Uses phone as primary lookup key, falls back to email
    const SUPABASE_URL = process.env.SUPABASE_URL;
    const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;
    let contactId; // Used later for survey write

    if (SUPABASE_URL && SUPABASE_KEY && (effectivePhone || callerEmail)) {
      const baseHeaders = {
        'Content-Type': 'application/json',
        'apikey': SUPABASE_KEY,
        'Authorization': `Bearer ${SUPABASE_KEY}`,
        'Prefer': 'return=representation'
      };

      // Map Vapi stage names to Supabase enum values
      const stageMap = {
        'Exploring':           'exploring',
        'Getting Started':     'getting_started',
        'Active Investor':     'active',
        'Experienced Investor':'experienced',
        'Veteran':             'veteran'
      };

      // Look up existing contact by phone or email
      // Try multiple phone formats since Supabase stores phones in various formats
      // E.164 (+18082190555), formatted ((808) 219-0555), raw digits (8082190555)
      let existing = [];

      if (callerEmail) {
        existing = await fetch(
          `${SUPABASE_URL}/rest/v1/contacts?email=eq.${encodeURIComponent(callerEmail)}&select=id&limit=1`,
          { headers: baseHeaders }
        ).then(r => r.json()).catch(() => []);
      }

      // Try formatted phone (XXX) XXX-XXXX — most common Supabase format
      if (!existing.length && callerPhoneDigits) {
        // Try formatted phone variants to match how GHL stores numbers
        const formattedPhone = '(' + callerPhoneDigits.slice(0,3) + ') ' + callerPhoneDigits.slice(3,6) + '-' + callerPhoneDigits.slice(6);
        existing = await fetch(
          `${SUPABASE_URL}/rest/v1/contacts?phone=eq.${encodeURIComponent(formattedPhone)}&select=id&limit=1`,
          { headers: baseHeaders }
        ).then(r => r.json()).catch(() => []);
      }

      // Try E.164 format (+1XXXXXXXXXX)
      if (!existing.length && effectivePhone) {
        existing = await fetch(
          `${SUPABASE_URL}/rest/v1/contacts?phone=eq.${encodeURIComponent(effectivePhone)}&select=id&limit=1`,
          { headers: baseHeaders }
        ).then(r => r.json()).catch(() => []);
      }

      // Try raw digits
      if (!existing.length && callerPhoneDigits) {
        existing = await fetch(
          // Fetch contacts and match by last 10 digits to handle format differences
          // e.g. "+1 912-168-1159" vs "9121681159" vs "(912) 168-1159"
          `${SUPABASE_URL}/rest/v1/contacts?select=id,phone&limit=5000`,
          { headers: baseHeaders }
        ).then(r => r.json()).then(all => {
          if (!Array.isArray(all)) return [];
          return all.filter(c => c.phone && c.phone.replace(/\D/g,'').slice(-10) === callerPhoneDigits);
        }).catch(() => []);
      }

      if (existing.length > 0) {
        // Contact exists — update name and phone only (don't overwrite other fields)
        contactId = existing[0].id;
        await fetch(`${SUPABASE_URL}/rest/v1/contacts?id=eq.${contactId}`, {
          method: 'PATCH',
          headers: baseHeaders,
          body: JSON.stringify({ full_name: trustedName, phone: effectivePhone, updated_at: new Date().toISOString() })
        });
        console.log('Supabase contact updated:', contactId);
      } else {
        // New contact — create with all available fields
        const created = await fetch(`${SUPABASE_URL}/rest/v1/contacts`, {
          method: 'POST',
          headers: baseHeaders,
          body: JSON.stringify({
            full_name:    trustedName,
            email:        callerEmail || null,
            phone:        effectivePhone,
            profile_type: profileType,
            created_at:   new Date().toISOString(),
            updated_at:   new Date().toISOString()
          })
        }).then(r => r.json()).catch(() => []);
        contactId = created[0]?.id;
        console.log('Supabase contact created:', contactId);
      }

      // Upsert investor profile if we have stage or strategy data
      if (contactId && (investorStage || strategiesArray.length)) {
        const profileData = {
          contact_id:                     contactId,
          investing_journey_stage:        stageMap[investorStage] || investorStage || null,
          investing_interests:            strategiesArray.length ? strategiesArray : null,
          accomplish_next_6_to_12_months: goals ? [goals] : null,
          updated_at:                     new Date().toISOString()
        };

        const existingProfile = await fetch(
          `${SUPABASE_URL}/rest/v1/investor_profiles?contact_id=eq.${contactId}&select=id&limit=1`,
          { headers: baseHeaders }
        ).then(r => r.json()).catch(() => []);

        if (existingProfile.length > 0) {
          await fetch(`${SUPABASE_URL}/rest/v1/investor_profiles?contact_id=eq.${contactId}`, {
            method: 'PATCH', headers: baseHeaders, body: JSON.stringify(profileData)
          });
        } else {
          await fetch(`${SUPABASE_URL}/rest/v1/investor_profiles`, {
            method: 'POST', headers: baseHeaders,
            body: JSON.stringify({ ...profileData, created_at: new Date().toISOString() })
          });
        }
        console.log('Supabase investor profile upserted');
      }
    }

    // Cross-door detection: check if this investor has prior vendor calls.
    // Runs BEFORE STEP 6 so resolvedProfileType is available for the GHL v2 update,
    // and BEFORE STEP 7 so the voice_agent_calls INSERT writes the correct value once.
    let resolvedProfileType = isBothCaller ? 'Both' : profileType;
    // Fullest name this phone has given on a past call (see STEP 7 caller_name).
    let priorFullName = '';
    if (SUPABASE_URL && SUPABASE_KEY && effectivePhone) {
      try {
        const priorInvResp = await fetch(
          `${SUPABASE_URL}/rest/v1/voice_agent_calls?caller_phone=eq.${encodeURIComponent(effectivePhone)}&select=profile_type,caller_name&order=created_at.desc&limit=10`,
          {
            headers: {
              'Content-Type': 'application/json',
              
              'apikey': SUPABASE_KEY,
              'Authorization': `Bearer ${SUPABASE_KEY}`
            }
          }
        );
        const priorInvRows = await priorInvResp.json();
        if (Array.isArray(priorInvRows)) {
          const priorInvTypes = priorInvRows.map(r => (r.profile_type || '').toLowerCase());
          const hadVendorBefore = priorInvTypes.some(t => t === 'vendor' || t.includes('vendor') || t === 'both');
          if (hadVendorBefore) resolvedProfileType = 'Both';
          for (const r of priorInvRows) {
            const n = String(r.caller_name || '').trim();
            if (!n || n.includes('<') || /unknown/i.test(n)) continue;
            if (n.split(/\s+/).length > priorFullName.split(/\s+/).filter(Boolean).length) priorFullName = n;
          }
        }
      } catch(e) {
        console.error('Cross-door check error (investor path):', e.message);
      }
      if (resolvedProfileType !== profileType && contactId) {
        try {
          await fetch(`${SUPABASE_URL}/rest/v1/contacts?id=eq.${contactId}`, {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'apikey': SUPABASE_KEY,
              'Authorization': `Bearer ${SUPABASE_KEY}`,
              'Prefer': 'return=minimal'
            },
            body: JSON.stringify({ profile_type: resolvedProfileType, updated_at: new Date().toISOString() })
          });
          console.log('Contact profile_type updated to', resolvedProfileType, 'for contact:', contactId);
        } catch(e) {
          console.error('Contact profile_type update error:', e.message);
        }
      }
    }
    console.log('Profile type resolved:', resolvedProfileType, '| original:', profileType);

    // --- STEP 6: GHL v2 API — update contact custom fields ---
    // GHL workflow variables ({{inboundWebhookRequest.*}}) cannot set SINGLE_OPTIONS
    // or MULTIPLE_OPTIONS custom fields. Those require a direct API call using the
    // Private Integration Token. We wait 4 seconds first to allow the GHL workflow
    // to create the contact before we try to update it.
    const GHL_API_KEY = process.env.GHL_API_KEY;
    if (GHL_API_KEY && effectivePhone) {
      try {
        // Wait for GHL workflow to finish creating/finding the contact
        await new Promise(r => setTimeout(r, 8000)); // 8s — allows GHL workflow time to create new contacts

        const last10 = effectivePhone.replace(/\D/g,'').slice(-10);
        const v2Headers = {
          'Authorization': `Bearer ${GHL_API_KEY}`,
          'Content-Type': 'application/json',
          'Version': '2021-07-28'
        };

        // Look up GHL contact ID from Supabase first — faster and more reliable
        // than GHL's contacts search API which has phone format matching issues
        let contact = null;
        try {
          const sbContactResp = await fetch(
            `${SUPABASE_URL}/rest/v1/contacts?select=ghl_contact_id,full_name,phone&limit=5000`,
            {
              headers: {
                'Content-Type': 'application/json',
                'apikey': SUPABASE_KEY,
                'Authorization': `Bearer ${SUPABASE_KEY}`
              }
            }
          );
          const sbContacts = await sbContactResp.json();
          if (Array.isArray(sbContacts)) {
            const sbMatch = sbContacts.find(c =>
              c.phone && c.phone.replace(/\D/g,'').slice(-10) === last10
            );
            if (sbMatch?.ghl_contact_id) {
              contact = { id: sbMatch.ghl_contact_id };
              console.log('GHL v2 contact found via Supabase:', sbMatch.ghl_contact_id, '| name:', sbMatch.full_name);
            }
          }
        } catch(e) {
          console.error('Supabase contact lookup error:', e.message);
        }

        // Fallback — use GHL contacts search API if Supabase lookup failed
        if (!contact?.id) {
          try {
            const phoneFormatted = `+1 ${last10.slice(0,3)}-${last10.slice(3,6)}-${last10.slice(6)}`;
            const searchResp = await fetch(
              `https://services.leadconnectorhq.com/contacts/?locationId=DNirEjy0ejVwbHsaBYrn&query=${encodeURIComponent(phoneFormatted)}`,
              { headers: v2Headers }
            );
            const searchData = await searchResp.json();
            const matches = searchData.contacts || [];
            const matched = matches.find(c => c.phone && c.phone.replace(/\D/g,'').slice(-10) === last10);
            if (matched) {
              contact = matched;
              console.log('GHL v2 contact found via search fallback:', contact.id);
            }
          } catch(e) {
            console.error('GHL v2 search fallback error:', e.message);
          }
        }

        if (!contact?.id) {
          console.log('GHL v2 contact not found for phone:', effectivePhone);
        }

        if (contact?.id) {
          // Map stage names to GHL SINGLE_OPTIONS picklist values
          // Map voice agent stage values to exact GHL picklist option labels
          // ghlStageMap defined at handler level above

          // Map strategy keys to exact GHL "What type of investing" picklist values
          const strategyToGHL = {
            'fix_and_flip':       'Fix & Flip',
            'buy_and_hold':       'Buy & Hold / Rentals',
            'brrrr':              'Buy & Hold / Rentals',
            'wholesale':          'Wholesaling',
            'wholesaling':        'Wholesaling',
            'short_term_rental':  'Short Term Rentals',
            'creative_financing': 'Creative Financing',
            'development':        'New Construction / Development',
            'notes_lending':      'Notes / Lending',
            'raising_capital':    'Syndication / Capital Raising',
            'syndication':        'Syndication / Capital Raising',
            'commercial':         'Commercial Real Estate',
            'multi_family':       'Commercial Real Estate',
            'not_sure':           "I'm not sure yet, I'm here to learn",
          };

          // Map goals to GHL "What are you trying to accomplish" picklist values
          const goalToGHL = {
            'first_deal':         'Close my first deal',
            'passive_income':     'Build passive income / cash flow',
            'portfolio':          'Build a real estate portfolio',
            'financial_freedom':  'Achieve financial freedom',
            'replace_income':     'Replace my W2 income',
            'scale':              'Scale my existing portfolio',
            'capital':            'Raise capital or private money',
            'connections':        'Connect with other investors',
            'education':          'Learn more about investing',
          };

          // Update SINGLE_OPTIONS and MULTIPLE_OPTIONS fields that cannot be
          // set via the inbound webhook payload
          const updateResp = await fetch(
            `https://services.leadconnectorhq.com/contacts/${contact.id}`,
            {
              method: 'PUT',
              headers: {
                'Authorization': `Bearer ${GHL_API_KEY}`,
                'Content-Type': 'application/json',
                'Version': '2021-07-28'
              },
              body: JSON.stringify({
                customFields: [
                  // ── VOICE AGENT FIELDS ──────────────────────────────────
                  { id: 'Ed5YpSfkVwceWfnuDK8M', field_value: structured.tier || '1_info' },
                  { id: 'OuoM1zSW9cwlMxpceERy', field_value: bookingRequired },
                  { id: '6VsempNA8BBF65gPShrQ', field_value: structured.handoffChannel || 'sms' },
                  { id: '4fpADU1aLMIF5GMW85bo', field_value: 'unknown' },
                  { id: 'XLTxDRmto8uDjYhkeEsq', field_value: isNoMatch ? 'true' : 'false' },

                  // ── INVESTOR QUESTIONNAIRE FIELDS ────────────────────────
                  // These fields mirror the GHL intake form — populated from
                  // voice agent conversation so the profile is complete whether
                  // the investor filled out the form or called in.

                  // Where are you in your investing journey? (SINGLE_OPTIONS)
                  { id: 'swDtahR8SAnG4S34s2a6', field_value: ghlStageMap[investorStage] || investorStage },

                  // Profile type (SINGLE_OPTIONS)
                  { id: 'mTmRVbyZKGqVXqHvhsX6', field_value: resolvedProfileType },

                  // What type of investing are you most interested in? (MULTIPLE_OPTIONS)
                  // Map strategy key to exact GHL picklist label
                  ...(strategiesArray.length > 0 ? [{
                    id: 'hf9VEhcVwgyNXP3qbzsA',
                    field_value: strategyToGHL[strategiesArray[0]?.toLowerCase()] || strategiesArray[0]
                  }] : []),

                  // What are you trying to accomplish in the next 6 to 12 months? (MULTIPLE_OPTIONS)
                  ...(goals ? [{
                    id: 't150aKjUz1KvU183CtJw',
                    field_value: goals.split(',')[0].trim().slice(0, 100)
                  }] : []),

                  // Would you like us to connect you with a mentor? (SINGLE_OPTIONS)
                  ...(bookingRequired === 'true' ? [{
                    id: 'kKWtIpls9sY2W4BZJMi8',
                    field_value: 'Yes'
                  }] : []),

                  // Would you like us to connect you with professionals? (SINGLE_OPTIONS)
                  ...(vendorMatchesResolved ? [{
                    id: 'K0oXRPbezNJdlHutBGOa',
                    field_value: 'Yes'
                  }] : []),

                  // Would you like us to connect with other investors? (SINGLE_OPTIONS)
                  { id: 'lcemjR9gDTWWgKWrG7bU', field_value: 'Yes' },

                  // Funding & Financial needs (MULTIPLE_OPTIONS)
                  ...(blocker === 'capital' || structured.tier === '2_vendor' ? [{
                    id: 'A6d3LiW4tm4sRYgKkexW',
                    field_value: 'Private Money / Hard Money'
                  }] : []),

                  // Deals & Opportunities — set if blocker is deals or wholesale strategy
                  ...(blocker === 'deals' || (strategiesArray || []).some(s => s.toLowerCase().includes('wholesale')) ? [{
                    id: 'xRQGkFLJLgH0L3RQUxKF',
                    field_value: 'Off Market Deals'
                  }] : []),

                  // Team & Vendors — set if blocker is team or contractors
                  ...(blocker === 'team' || blocker === 'contractors' ? [{
                    id: 'oiMoxdyO8wHRWl8ECyug',
                    field_value: 'Contractors'
                  }] : []),

                  // Select Commercial Asset Types — set if strategy is commercial
                  ...((strategiesArray || []).some(s => ['commercial','multi_family','self_storage','assisted_living'].includes(s.toLowerCase())) ? [{
                    id: 'fSCzPFTuniRg0Lce2CCf',
                    field_value: strategiesArray.find(s => ['commercial','multi_family','self_storage','assisted_living'].includes(s.toLowerCase())) || 'Multi-Family'
                  }] : []),

                  // Do you want access to off-market opportunities?
                  ...(blocker === 'deals' ? [{
                    id: 'a51p8NV5scymqkF2sXbr',
                    field_value: 'Yes'
                  }] : []),

                  // Message field — call summary (LARGE_TEXT, can be set via v2 API)
                  ...(summary ? [{
                    id: 'TCCSXzunxUqJme5YtGSr',
                    field_value: summary.slice(0, 500)
                  }] : []),

                ].filter(f => f.field_value)
              })
            }
          );
          console.log('GHL v2 contact fields updated:', updateResp.status);

          // --- Clear stale vendor fields on non-vendor calls ---
          // The main PUT above filters out empty values, so it can never blank a
          // field. That means a vendor Service Type written on a PRIOR vendor call
          // would survive into a later investor call and wrongly trip the workflow's
          // "Vendor Service Type is not empty" branch. This second PUT explicitly
          // writes empty strings to the seven Voice Agent Vendor fields (no empty
          // filter) so every non-vendor call resets them. isVendorCaller was already
          // false to reach this block, so this only runs for investors.
          //
          // EXCEPTION: a "both" caller (investor who also enrolled as a vendor on this
          // same call) must KEEP their vendor fields so the team can vet them, so skip
          // the clear for them. The other half of the fix adds the vendor answers + the
          // Vendor Pending Review / va-vendor-enroll tags to the webhook payload.
          if (isBothCaller) {
            console.log('Both caller — keeping vendor fields, skipping stale-vendor clear');
          } else {
          try {
            const clearResp = await fetch(
              `https://services.leadconnectorhq.com/contacts/${contact.id}`,
              {
                method: 'PUT',
                headers: {
                  'Authorization': `Bearer ${GHL_API_KEY}`,
                  'Content-Type': 'application/json',
                  'Version': '2021-07-28'
                },
                body: JSON.stringify({
                  customFields: [
                    { id: 'ESvM4hhpSnQWiuluGard', field_value: '' }, // Voice Agent Vendor Service Type
                    { id: '1nvU9eGll7NYZ73YIR7e', field_value: '' }, // Voice Agent Vendor Investor Types
                    { id: 'vdrZr28gqAsDntrN6CPG', field_value: '' }, // Voice Agent Vendor Market
                    { id: 'kzolZI3cyPGf4THu00T0', field_value: '' }, // Voice Agent Vendor REIA Connection
                    { id: 'tvoRTYDCkAbIjslA7PGC', field_value: '' }, // Voice Agent Vendor Enrollment Interest
                    { id: 'ttt3eBFkIUjIqV6JBrpF', field_value: '' }, // Voice Agent Vendor Follow Up Preference
                    { id: 'IzhYTD89SrsXDUZFGxLK', field_value: '' }  // Voice Agent Vendor Summary
                  ]
                })
              }
            );
            console.log('GHL v2 stale vendor fields cleared:', clearResp.status);
          } catch(e) {
            console.error('GHL v2 vendor field clear error:', e.message);
          }
          } // end non-both-caller stale vendor field clear
        } else {
          console.log('GHL v2 contact not found for phone:', effectivePhone);
        }
      } catch(e) {
        // Non-fatal — log error but don't crash the whole sync
        console.error('GHL v2 API update error:', e.message);
      }
    }

    // --- 870: resolve ghl_contact_id for this call record ---
    // Link the call to the caller's GHL contact at write time whenever we already
    // know them. The contacts mirror carries ghl_contact_id for every known
    // contact. A brand-new caller is not in the mirror yet (GHL creates their
    // contact ~30s after the call), so those rows stay null here and are linked
    // later by the nightly backfill cron (api/backfill-call-identity.js).
    // When contactId is known this is a cheap single-row fetch by id; otherwise
    // we fall back to a last-10 phone match against the mirror.
    let ghlContactId = null;
    if (SUPABASE_URL && SUPABASE_KEY) {
      try {
        const giHeaders = {
          'Content-Type': 'application/json',
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`
        };
        if (contactId) {
          const giRow = await fetch(
            `${SUPABASE_URL}/rest/v1/contacts?id=eq.${contactId}&select=ghl_contact_id&limit=1`,
            { headers: giHeaders }
          ).then(r => r.json()).catch(() => []);
          if (Array.isArray(giRow) && giRow[0]) ghlContactId = giRow[0].ghl_contact_id || null;
        } else if (callerPhoneDigits) {
          const giRows = await fetch(
            `${SUPABASE_URL}/rest/v1/contacts?select=id,ghl_contact_id,phone&ghl_contact_id=not.is.null&limit=5000`,
            { headers: giHeaders }
          ).then(r => r.json()).catch(() => []);
          if (Array.isArray(giRows)) {
            const giMatch = giRows.find(c => c.phone && c.phone.replace(/\D/g, '').slice(-10) === callerPhoneDigits);
            if (giMatch) { ghlContactId = giMatch.ghl_contact_id || null; if (!contactId) contactId = giMatch.id; }
          }
        }
        if (ghlContactId) console.log('870: linked call to ghl_contact_id', ghlContactId);
      } catch(e) {
        console.error('870 ghl_contact_id resolve error:', e.message);
      }
    }

    // --- STEP 7: Write voice agent call history to Supabase ---
    // Stores every call in voice_agent_calls — dedicated to voice agent history.
    // NOTE: readiness_surveys is reserved for GHL form submissions only.
    // Writes for ALL callers regardless of whether contactId was resolved.
    if (SUPABASE_URL && SUPABASE_KEY) {
      try {
        const baseHeaders2 = {
          'Content-Type': 'application/json',
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`,
          'Prefer': 'return=minimal'
        };

        // Calculate call duration. Vapi puts startedAt/endedAt/durationSeconds
        // directly on payload.message, NOT under .call — the old .call path is
        // why this was null. Prefer Vapi's own durationSeconds, then durationMs,
        // then compute from timestamps, with .call.* as a last-resort fallback.
        const msgI = payload.message || {};
        const callStartedAt = msgI.startedAt || payload.message?.call?.startedAt || payload.call?.startedAt || null;
        const callEndedAt   = msgI.endedAt   || payload.message?.call?.endedAt   || payload.call?.endedAt   || null;
        const dSecsI = Number(msgI.durationSeconds);
        const dMsI   = Number(msgI.durationMs);
        let callDurationSecs = null;
        if (Number.isFinite(dSecsI) && dSecsI > 0) {
          callDurationSecs = Math.round(dSecsI);
        } else if (Number.isFinite(dMsI) && dMsI > 0) {
          callDurationSecs = Math.round(dMsI / 1000);
        } else if (callStartedAt && callEndedAt) {
          const s = Math.round((new Date(callEndedAt) - new Date(callStartedAt)) / 1000);
          callDurationSecs = Number.isFinite(s) ? s : null;
        }

        // A returning caller is never asked for a last name again (prompt v11), so
        // this call's record may hold only the first name. Keep the fuller name a
        // past call from the same phone gave, when the first names agree (bug:
        // Lani re-asked the last name on Journey A calls 3 and 4, 2026-11-10).
        const firstOf = (n) => String(n || '').trim().split(/\s+/)[0].toLowerCase();
        const nameForRecord = (priorFullName && (!callerName || (firstOf(callerName) === firstOf(priorFullName)
          && priorFullName.split(/\s+/).length > String(callerName).trim().split(/\s+/).length)))
          ? priorFullName : (callerName || '');
        // Full transcript for the daily call review (lani_call_reviews). Vapi sends
        // it as a string on the end-of-call artifact. Capped to keep rows small.
        const transcriptText = String(payload.message?.artifact?.transcript || payload.message?.transcript || payload.artifact?.transcript || '').slice(0, 60000);

        // 1086: inference-only follow-up grouping. Picks a cadence group from
        // what the call already produced, drafts a check-in SMS, and summarises
        // the next need. Dormant until the GHL follow-up workflow reads these.
        const recommendedForFollowUp = structured.recommendedNextStep || recommendedNextStep;
        const followUpGroup = pickFollowUpGroup({
          isVendor: false,
          investorStage,
          blocker,
          goals,
          summary,
          recommendedNext: recommendedForFollowUp,
          vendorMatches: vendorMatchesResolved,
          educatorMatch: matchedEducatorName,
          endedReason,
          callDurationSecs
        });
        const nextNeeds = buildNextNeeds({
          recommendedNext: recommendedForFollowUp,
          blocker,
          goals,
          specificNeed
        });
        const checkInMessage = buildCheckInMessage(followUpGroup, nameForRecord, nextNeeds);

        const callRecord = {
          contact_id:       contactId || null,
          ghl_contact_id:   ghlContactId || null,   // 870: link call to GHL contact (nightly backfill fills new callers)
          caller_name:      nameForRecord,
          transcript:       transcriptText || null,
          caller_phone:     effectivePhone || '',
          // caller_email removed — emails not collected during voice calls
          investor_stage:   investorStage || '',
          profile_type:     resolvedProfileType || '',
          path:             (investorStage === 'Exploring' || investorStage === 'Getting Started') ? 'A' : 'B',
          tier:             structured.tier || '1_info',
          strategies:       strategiesArray.length ? strategiesArray : null,
          blocker:          blocker || '',
          goals:            goals || '',
          already_tried:    structured.alreadyTried || '',
          summary:          summary || '',
          vendor_matches:   vendorMatchesResolved,
          tool_matches:     structured.toolMatches || '',
          educator_match:   matchedEducatorName || '',
          booking_url:      educatorBookingUrl || structured.bookingUrl || '',
          booking_required: bookingRequired === 'true',
          stack_summary:    structured.stackSummary || summary || '',
          recommended_next: structured.recommendedNextStep || recommendedNextStep || '',
          handoff_channel:  structured.handoffChannel || 'sms',
          vendor_contacted: 'unknown',
          vapi_call_id:     payload.message?.call?.id || payload.call?.id || null,
          call_duration_secs: callDurationSecs,
          ended_reason:     endedReason || null,   // 912: lets recall tell a completed call from a cut-short one
          follow_up_group:  followUpGroup,          // 1086: inference-only cadence bucket
          check_in_message: checkInMessage || null, // 1086: draft check-in SMS (text groups only)
          next_needs:       nextNeeds || null,      // 1086: compact "what they need next"
          created_at:       new Date().toISOString(),
          updated_at:       new Date().toISOString()
        };

        await fetch(`${SUPABASE_URL}/rest/v1/voice_agent_calls`, {
          method: 'POST',
          headers: baseHeaders2,
          body: JSON.stringify(callRecord)
        });
        console.log('Voice agent call history written for:', callerName);
      } catch(e) {
        console.error('Voice agent call history write error:', e.message);
      }
    }

    // --- STEP 8: Create roadmap (post-call, investor calls only) ---
    // Re-homed here from the (reverted) resources.js live-path attempt — this
    // handler only reaches here for investors (the vendor fork above already
    // returned early), runs after the caller hung up, and has a resolved
    // contact_id, so it is safe to simply await createRoadmap with no
    // waitUntil/fire-and-forget. A failure here must not affect the rest of
    // end-of-call sync, which has already completed by this point.
    if (SUPABASE_URL && SUPABASE_KEY) {
      try {
        const primaryStrategy = (strategiesArray[0] || '').toLowerCase().trim() || null;

        if (!primaryStrategy) {
          console.log('Roadmap creation skipped — no strategy available');
        } else {
          const stageShortMap = {
            'Exploring':            'exploring',
            'Getting Started':      'getting_started',
            'Active Investor':      'active',
            'Experienced Investor': 'experienced',
            'Veteran':              'veteran'
          };
          const roadmapStage = stageShortMap[investorStage] || investorStage || null;

          const roadmapHeaders = {
            'Content-Type': 'application/json',
            'apikey': SUPABASE_KEY,
            'Authorization': `Bearer ${SUPABASE_KEY}`
          };

          // Idempotency: skip if an active roadmap already exists for this
          // contact (or phone, if contact_id didn't resolve) + strategy.
          const idFilter = contactId
            ? `contact_id=eq.${contactId}`
            : effectivePhone ? `phone=eq.${encodeURIComponent(effectivePhone)}` : null;

          let hasActiveRoadmap = false;
          if (idFilter) {
            const existingRoadmaps = await fetch(
              `${SUPABASE_URL}/rest/v1/caller_roadmaps?${idFilter}&strategy=eq.${encodeURIComponent(primaryStrategy)}&status=eq.active&select=id&limit=1`,
              { headers: roadmapHeaders }
            ).then(r => r.json()).catch(() => []);
            hasActiveRoadmap = Array.isArray(existingRoadmaps) && existingRoadmaps.length > 0;
          }

          if (hasActiveRoadmap) {
            console.log('Roadmap creation skipped — active roadmap already exists for this contact/phone + strategy');
          } else {
            await ensureRoadmapRefs();

            const diagnosis = {
              strategy:           primaryStrategy,
              stage:              roadmapStage,
              deal_count:         dealCountParsed,
              stated_stuck_point: blocker || null,     // blocker is a reasonable proxy for now
              education_history:  null,
              already_tried:      structured.alreadyTried || null,
              signals:            {},
              phone:              effectivePhone || null,
              contact_id:         contactId || null,
            };

            const roadmapResult = await createRoadmap(diagnosis, { url: SUPABASE_URL, key: SUPABASE_KEY });
            console.log('Roadmap created:',
              roadmapResult.route === 'contributor_handoff'
                ? 'contributor_handoff route (no roadmap created)'
                : `roadmap_id ${roadmapResult.roadmap_id} (${roadmapResult.archetype_key}, entry phase ${roadmapResult.entry_phase_order})`);
          }
        }
      } catch (e) {
        console.error('Roadmap creation error (non-fatal):', e.message);
      }
    }

    // --- STEP 7: Referral log (vendor_referrals = the partner billing record) ---
    // One row per partner delivered on this call, written only once the
    // follow-up has been handed to GHL (webhook accepted). Partners only:
    // find_resources only ever matches enroll_vendor_match=true vendors.
    // billable=false for a TESTING record, or when the same partner already went
    // to the same caller in the last 30 days (Chris's billing rule, row 284).
    // A retried webhook for the same call never writes a second row.
    if (SUPABASE_URL && SUPABASE_KEY && vapiCallId && stackVendors.length && ghlResp && ghlResp.ok) {
      try {
        const rh = { 'Content-Type': 'application/json', apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` };
        const already = await (await fetch(
          `${SUPABASE_URL}/rest/v1/vendor_referrals?vapi_call_id=eq.${encodeURIComponent(vapiCallId)}&select=vendor_ghl_record_id`,
          { headers: rh })).json();
        const done = new Set((Array.isArray(already) ? already : []).map(r => r.vendor_ghl_record_id));
        const since = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
        const rows = [];
        const notify = [];   // non-TESTING partners to notify via GHL (option 2)
        for (const v of stackVendors) {
          if (done.has(v.id)) continue;
          let billable = true, note = '';
          const isTesting = /testing/i.test(v.name || '');
          if (isTesting) { billable = false; note = 'TESTING record'; }
          else if (effectivePhone) {
            const prior = await (await fetch(
              `${SUPABASE_URL}/rest/v1/vendor_referrals?vendor_ghl_record_id=eq.${encodeURIComponent(v.id)}&caller_phone=eq.${encodeURIComponent(effectivePhone)}&referral_delivered_at=gte.${encodeURIComponent(since)}&select=id&limit=1`,
              { headers: rh })).json();
            if (Array.isArray(prior) && prior.length) { billable = false; note = 'Repeat to same caller within 30 days'; }
          }
          rows.push({
            caller_contact_id: /^[0-9a-f-]{36}$/i.test(String(contactId || '')) ? contactId : null,
            caller_phone: effectivePhone || null,
            caller_name: trustedName || null,
            vendor_ghl_record_id: v.id,
            vendor_company_name: v.name || null,
            vendor_category: v.service || null,
            referral_delivered_at: new Date().toISOString(),
            delivery_channel: 'sms',
            source: 'voice_agent',
            vapi_call_id: vapiCallId,
            billable,
            billing_note: note || null
          });
          if (!isTesting) notify.push(v);   // every delivered referral except TESTING
        }
        if (rows.length) {
          const ins = await fetch(`${SUPABASE_URL}/rest/v1/vendor_referrals`, {
            method: 'POST', headers: { ...rh, Prefer: 'return=minimal' }, body: JSON.stringify(rows)
          });
          console.log('Referral log:', rows.length, 'row(s) written | status', ins.status);
        }

        // --- Partner referral notice (option 2: GHL inbound webhook -> workflow) ---
        // One notice per newly-logged, non-TESTING partner (the `done` set above
        // already makes a webhook retry a no-op, so no partner is texted twice).
        // Sends the partner the caller's name, need and contact so they can follow
        // up. INERT until GHL_PARTNER_WEBHOOK_URL is set (the "Voice Agent - Partner
        // Referral Notice" workflow is owned by ops). Non-fatal; per-POST isolation.
        const PARTNER_WEBHOOK_URL = process.env.GHL_PARTNER_WEBHOOK_URL;
        if (PARTNER_WEBHOOK_URL && notify.length) {
          let sent = 0;
          for (const v of notify) {
            try {
              const pr = await fetch(PARTNER_WEBHOOK_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  // Standard GHL contact keys so the inbound-webhook workflow gets a
                  // contact context and resolves/creates the PARTNER as the contact.
                  // Without these GHL offers no contact actions and SMS has no target.
                  // These are always the PARTNER (the SMS recipient), never the caller.
                  phone:                 v.phone || '',
                  first_name:            v.name || '',
                  // Descriptive fields for the SMS body tokens.
                  partner_company_name:  v.name || '',
                  partner_phone:         v.phone || '',
                  vendor_ghl_record_id:  v.id || '',
                  caller_name:           trustedName || '',
                  caller_phone:          effectivePhone || '',
                  caller_email:          callerEmail || '',
                  requested_service:     v.service || '',
                  vapi_call_id:          vapiCallId,
                  referral_delivered_at: new Date().toISOString()
                })
              });
              if (pr.ok) sent++;
              else console.error('Partner notice non-200:', pr.status, 'for', v.name);
            } catch (e) {
              console.error('Partner notice error (non-fatal):', e.message, 'for', v.name);
            }
          }
          console.log('Partner notices:', sent, 'of', notify.length, 'posted to GHL_PARTNER_WEBHOOK_URL');
        }
      } catch (e) {
        console.error('Referral log / partner notice error (non-fatal):', e.message);
      }
    }

    // Return success with GHL webhook status if available
    // ghlResp may be undefined if GHL_WEBHOOK_URL env var is not set
    return res.status(200).json({
      ok: true,
      ghlStatus: typeof ghlResp !== 'undefined' ? ghlResp.status : 'no_webhook'
    });

  } catch(e) {
    // Top-level catch — log full error and return 500
    // This should never fire if all inner try/catch blocks are working correctly
    console.error('ghl-sync error:', e.message);
    return res.status(500).json({ error: e.message });
  }
}