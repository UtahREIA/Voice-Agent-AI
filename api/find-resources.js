/**
 * find-resources.js — the single V2 lookup tool (Vapi tool: find_resources).
 *
 * Replaces the seven V1 lookup tools. Lani works out the need with her own rules
 * first, then calls this ONCE with up to 5 typed needs. It matches DIRECTLY on
 * GHL service keys, topics and levels — no vendor_routing_matrix, no
 * blocker_service_mapping, no education_routing_matrix (all retire at the switch).
 *
 * Spec: claude/LANI-VENDOR-LOOKUP-SPEC.md (Chris, 2026-10-14). Owner: David/chat 6.
 * Tool attach to any assistant needs Chris's approval + a 'planned' tracker row.
 *
 * Reuse: PLAIN_WORDS + column names from api/lib/lani-catalog.js; the geo scorer
 * shape from api/vendors.js; least-recently-referred from vendor_referrals.
 *
 * Input (tool arguments):
 *   { needs: [ { type, topic?, level?, service?, city?, county?, state? }, ... ] }
 *   type ∈ utah_reia | educator | class | tool | event | vendor
 *   (a single need may also be passed as the top-level object.)
 *
 * Output (tool result, JSON string):
 *   { needs: [ { type, requested, status, matches:[{id,name,description,cost,
 *     booking_link,closest_fit}], note } ] }
 *   status ∈ ok | no_match | needs_location
 */

import { PLAIN_WORDS } from './lib/lani-catalog.js';
import { setCors } from './lib/cors.js';
import { checkRateLimit } from './lib/rate-limit.js';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;

// ── Vocabulary maps ────────────────────────────────────────────────────────
// Reverse of PLAIN_WORDS (plain words -> GHL key) so a caller's plain "fix and
// flip" resolves to the topic key fix__flip. An already-key value passes through.
const KEY_BY_PLAIN = (() => {
  const m = {};
  for (const [key, plain] of Object.entries(PLAIN_WORDS)) {
    m[plain.toLowerCase()] = key;
    m[key.toLowerCase()] = key; // identity so keys pass through
  }
  return m;
})();

// Spec level words -> GHL educational_level keys.
const LEVEL_KEY = {
  new: 'exploring__new', exploring: 'exploring__new', 'new and exploring': 'exploring__new',
  getting_started: 'getting_started', 'getting started': 'getting_started', started: 'getting_started',
  active: 'active_investor', 'active investor': 'active_investor', active_investor: 'active_investor',
  experienced: 'experienced_investor', 'experienced investor': 'experienced_investor', experienced_investor: 'experienced_investor',
  veteran: 'veteran__operator', 'veteran operator': 'veteran__operator', veteran__operator: 'veteran__operator', operator: 'veteran__operator'
};

// Commercial sub-assets collapse to the 'commercial' topic (education/tool/
// educator records carry 'commercial', not the per-asset key). A match via this
// collapse is a RELATED match (closest_fit), never an exact one.
const COMMERCIAL_ASSETS = new Set([
  'industrial', 'retail', 'multi_family', 'self_storage', 'mobile_home',
  'hotel', 'assisted_living', 'farm_land', 'rv_parks'
]);

// Vendor columns we MATCH on. Spec 4b: other_contractor and other_vendor_services
// are GAP fields, never match fields, so they are excluded here (they are still
// shown in the catalog, just not matched).
const VENDOR_MATCH_ARRAY_COLS = [
  'funding_financial', 'loan_product', 'deals_opportunities', 'team_vendors',
  'attorney_subclass', 'operations', 'development_land', 'education_tech_tools'
];
const VENDOR_MATCH_TEXT_COLS = ['contractor_speciality']; // subtype text, matchable
// Spec 4b: parent values are NOT matchable when a sub-type exists — match the
// sub-type only. A vendor tagged with just a bare parent token never matches.
const PARENT_TOKENS = new Set(['attorney', 'contractor', 'mortgage_broker']);
// Generic role WORDS that must never anchor a vendor match on their own (the
// word-level counterpart of PARENT_TOKENS). "real estate attorney" must match on
// real/estate, not on the shared word "attorney" that every attorney carries.
const PARENT_WORDS = new Set(['attorney', 'contractor', 'mortgage', 'broker']);
// Grammatical glue words that must never anchor a vendor match. Lani sends the
// service as free text (e.g. "tax professional for depreciation and 1031"), so
// without this the old substring match let "for" hit "formation" and "and" hit
// "landlord", pulling unrelated attorneys into a tax request (cards 38/43, 2026-10-22).
// Role words name WHAT KIND of professional a vendor is. When the request names
// a role and a vendor token names a DIFFERENT role, the token cannot match, even
// if other words overlap. Bug 2026-11-10 (card 49): "real estate agent" matched
// JMOSS (real_estate_transaction_attorney) on the shared words real/estate, and the
// attorney outranked the real agent because attorney_subclass scores as a subtype.
// Synonyms fold to one role so "lawyer" still finds attorneys and "realtor" agents.
const ROLE_OF = {
  agent: 'agent', agents: 'agent', realtor: 'agent', realtors: 'agent',
  attorney: 'attorney', attorneys: 'attorney', lawyer: 'attorney', lawyers: 'attorney',
  lender: 'lender', lenders: 'lender', lending: 'lender',
  broker: 'broker', brokers: 'broker',
  inspector: 'inspector', inspectors: 'inspector', inspection: 'inspector',
  appraiser: 'appraiser', appraisers: 'appraiser', appraisal: 'appraiser',
  manager: 'manager', managers: 'manager', management: 'manager',
  contractor: 'contractor', contractors: 'contractor',
  advisor: 'advisor', advisors: 'advisor', adviser: 'advisor',
  coach: 'coach', coaches: 'coach', bookkeeper: 'bookkeeper', accountant: 'accountant',
  custodian: 'custodian', stager: 'stager', engineer: 'engineer', surveyor: 'surveyor',
  architect: 'architect', wholesaler: 'wholesaler', designer: 'designer',
  insurance: 'insurer', insurer: 'insurer',
  photographer: 'photographer', videographer: 'photographer', coordinator: 'coordinator', assistant: 'assistant', assistants: 'assistant',
  // "tax" names a kind of its own (tax pro / accountant). Without it a "real
  // estate tax professional" request had no role, so a real-estate attorney
  // matched on "real estate" and the tax need went unmet (1062 card 79). The
  // real tax vendor is tagged accountant__tax_specialist, which carries 'tax'.
  tax: 'tax', taxes: 'tax'
};
// Request words people say for the same thing a GHL key spells differently.
const WORD_SYNONYM = { lawyer: 'attorney', lawyers: 'attorney', realtor: 'real estate agent', realtors: 'real estate agent', cpa: 'accountant',
  dispute: 'litigation', lawsuit: 'litigation', sue: 'litigation',
  fence: 'fencing', fences: 'fencing', window: 'window', windows: 'window', paver: 'paving', deck: 'deck', decks: 'deck',
  exterminator: 'pest control', asphalt: 'asphalt', excavator: 'excavation', videographer: 'videographer' };
// Roles whose vendors serve the whole state, so a request naming one is never a
// local service even if it also mentions a local word ("lawyer for a contractor dispute").
const STATEWIDE_ROLES = new Set(['attorney', 'lender', 'broker', 'accountant', 'advisor', 'custodian', 'bookkeeper']);
const rolesOf = (text) => new Set(lc(text).split(/[^a-z0-9]+/).map(w => ROLE_OF[w]).filter(Boolean));

const SERVICE_STOPWORDS = new Set([
  'for', 'and', 'the', 'with', 'who', 'that', 'can', 'will', 'our', 'your',
  'their', 'need', 'needs', 'help', 'want', 'looking', 'someone', 'person',
  'about', 'from', 'into', 'this', 'these', 'those', 'any', 'some', 'get',
  // Generic business nouns: "title company" must match on "title", not on the
  // "company" in loan_servicing_company (2026-11-11).
  'company', 'companies', 'service', 'services', 'specialist', 'specialists',
  'professional', 'professionals', 'provider', 'providers', 'firm', 'group', 'business',
  // "loan"/"loans" name no kind of help on their own and used to pull
  // loan_servicing_company into every loan product request (2026-11-19).
  'loan', 'loans',
  // "installer" is on several trades; the thing being installed carries the match.
  'installer', 'installers', 'install', 'installation',
  // Generic dwelling / property-type nouns. Caller context like "single family
  // home" must never let an incidental vendor word carry a match: a DSCR lender
  // tagged heloc__home_equity matched "electrician ... single family home" on
  // the word "home" (1062 card 75). Property type is matched from
  // need.property_type, not from these words in the service string.
  'home', 'homes', 'house', 'houses', 'single', 'family', 'unit', 'units', 'property', 'properties'
]);
// Two-letter words that are real request terms (the VA loan product).
const SHORT_TERMS = new Set(['va']);

// Local service types (spec section 4). A local type requested with no city/
// county returns needs_location so Lani asks and looks up again. This is the
// approved list from the spec; Chris owns changes. Architects are NOT local.
const LOCAL_SERVICE_HINTS = [
  'contractor', 'trade', 'electric', 'plumb', 'hvac', 'roof', 'floor', 'drywall',
  'paint', 'framing', 'concrete', 'foundation', 'landscap', 'demolition', 'restoration',
  'appraiser', 'inspector', 'inspection', 'stager', 'staging', 'leasing agent',
  'property manager', 'property management', 'cleaning', 'co-host', 'cohost', 'turnover',
  'furniture', 'permit consultant', 'agent', 'wholesaler', 'bird dog', 'surveyor',
  'engineer', 'geotech', 'environmental', 'zoning',
  // Trades added to GHL in December 2026.
  'asbestos', 'meth remediation', 'meth clean', 'countertop', 'deck', 'patio', 'excavat', 'grading', 'fenc',
  'fire sprinkler', 'garage door', 'shower door', 'gutter', 'insulation', 'masonry', 'paving', 'asphalt',
  'pest control', 'exterminator', 'railing', 'siding', 'finish carpenter', 'window install', 'door install'
];
// Out-of-Utah: these vendor kinds are state-regulated, so warn coverage may not
// extend to the caller's state (spec section 4).
const STATE_SCOPED_HINTS = ['lend', 'loan', 'mortgage', 'attorney', 'legal', 'insurance', 'title', 'escrow'];

// Two services can share a word and still be different kinds of help. Returns
// false when this GHL value is the wrong one of the pair for the request:
//   life / health insurance        vs property insurance
//   commercial inspector/appraiser vs residential
//   commercial real estate broker  vs commercial mortgage broker
//   estate planning attorney       vs real estate attorney
const insuranceKind = (t) => /\blife\b/.test(t) ? 'life' : /\b(health|medical|dental|vision)\b/.test(t) ? 'health' : 'property';
export function sameKind(token, request, propertyType = '') {
  const t = String(token || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const q = String(request || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  // An insurance request only ever matches insurance ("life insurance agent" is
  // not a real estate agent, "health insurance broker" is not a mortgage broker).
  if (/\binsurance\b/.test(q) && !/\binsurance\b/.test(t)) return false;
  if (/\binsurance\b/.test(t) && insuranceKind(t) !== insuranceKind(q)) return false;
  // Lawn pests are not house pests.
  if (/\blawn\b/.test(t) && !/\b(lawns?|yards?|grass|turf|landscap\w*)\b/.test(q)) return false;
  const asksCommercial = /\b(commercial|retail|office|industrial|warehouse|apartments?)\b/.test(q)
    || propertyType === 'commercial' || propertyType === 'apartments';
  if (/^(inspector|appraiser) commercial\b/.test(t)) return asksCommercial;
  if (/^(home inspector|appraiser)$/.test(t)) return !asksCommercial;
  const asksLoan = /\b(mortgage|loans?|lend\w*|financ\w*|refi\w*|sba|dscr)\b/.test(q);
  if (/^commercial broker$/.test(t)) return asksCommercial && !asksLoan;
  if (/^commercial mortgage\b/.test(t) && !asksLoan && /\b(broker|agent|realtor)\b/.test(q)) return false;
  const asksEstate = /\b(estate plan\w*|living trusts?|family trusts?|trust attorney|estate and trust|probate)\b/.test(q);
  if (/^estate trust\b/.test(t)) return asksEstate;
  if (asksEstate && /\battorney$/.test(t)) return false;
  return true;
}

const asArray = (v) => Array.isArray(v) ? v : (v === null || v === undefined || v === '' ? [] : [v]);
const lc = (v) => String(v || '').toLowerCase().trim();
const isTestRecord = (name) => /testing/i.test(String(name || ''));

// 961: contractor / property-manager routing by property type and project type.
// Caller phrasings fold to the canonical tokens stored on ghl_vendor_resources.
// Gate rule: a vendor is dropped only when it HAS a tag in the field and none of
// its tags match the caller's stated type; an UNTAGGED vendor stays in the
// general pool (transition-safe, like the geo fallback). Tokens must match the
// GHL field option values created for the vendor object (see migration 961).
export const PROPERTY_TYPE_SYNONYMS = {
  single_family:      ['single family', 'single-family', 'sfr', 'house', 'home', 'single fam'],
  small_multifamily:  ['small multifamily', 'multifamily', 'multi family', 'duplex', 'triplex', 'fourplex', 'two to four', '2 to 4', '2-4', 'plex'],
  apartments:         ['apartment', 'apartments', 'apartment complex', 'five or more', '5 or more', '5 plus', 'large multifamily'],
  commercial:         ['commercial', 'retail', 'office', 'industrial', 'warehouse']
};
export const PROJECT_TYPE_SYNONYMS = {
  repairs_rent_ready: ['repair', 'repairs', 'rent ready', 'rent-ready', 'rentready', 'turn', 'punch list', 'maintenance', 'make ready'],
  remodel_rehab:      ['remodel', 'rehab', 'flip', 'flips', 'brrrr', 'renovation', 'renovate', 'gut'],
  additions_adus:     ['addition', 'additions', 'adu', 'adus', 'accessory dwelling', 'basement finish'],
  new_construction:   ['new construction', 'new build', 'ground up', 'ground-up', 'build new'],
  commercial_buildout:['commercial build-out', 'commercial buildout', 'build out', 'buildout', 'tenant improvement', 'ti']
};
const normType = (s) => lc(s).replace(/[^a-z0-9]+/g, ' ').trim();
// Fold a caller phrase or a stored tag to its canonical token ('' if blank).
export function canonType(value, syn) {
  const w = normType(value);
  if (!w) return '';
  for (const tok of Object.keys(syn)) if (normType(tok) === w) return tok;          // already a token
  const ww = new Set(w.split(' ').filter(Boolean));                                 // caller's words
  for (const [tok, words] of Object.entries(syn)) {
    for (const phrase of words) {
      const pw = normType(phrase).split(' ').filter(Boolean);                        // whole-word match only,
      if (pw.length && pw.every(x => ww.has(x))) return tok;                         // so "plex" can't hit "complex"
    }
  }
  return w; // unknown value: compare on its normalized self
}
// Keep this vendor? Caller didn't ask -> keep. Vendor untagged -> keep. Else keep
// only if one of its tags folds to the caller's token.
export function typeGateOk(vendorTags, wantTok, syn) {
  if (!wantTok) return true;
  const tags = asArray(vendorTags);
  if (!tags.length) return true;
  return tags.some(t => canonType(t, syn) === wantTok);
}

// 975: property-manager rental types + partner exclusions.
export const RENTAL_TYPE_SYNONYMS = {
  // GHL drops hyphens WITHOUT adding an underscore, so the stored option values
  // are longterm/midterm/shortterm (one word) — include those (961/975 live keys).
  long_term:  ['long term', 'long-term', 'longterm', 'ltr', 'annual', 'yearly', 'year lease', '12 month'],
  mid_term:   ['mid term', 'mid-term', 'midterm', 'mtr', 'traveling nurse', 'corporate', 'furnished 30', '30 day', 'monthly furnished'],
  short_term: ['short term', 'short-term', 'shortterm', 'str', 'airbnb', 'vrbo', 'vacation rental', 'nightly', 'vacation']
};
export const EXCLUSION_SYNONYMS = {
  hoa:             ['hoa', 'hoas', 'homeowners association', 'home owners association', 'homeowner association'],
  student_housing: ['student housing', 'student', 'university housing', 'dorm', 'dormitory']
};
// Exclusion gate (975): keep the partner unless it EXCLUDES an attribute the
// caller's property carries. Partner excludes nothing -> keep; caller stated no
// attributes -> keep. Dormant until chat 5 sends need.property_attributes.
export function exclusionGateOk(vendorExclusions, callerAttrs) {
  const excl = asArray(vendorExclusions).map(t => canonType(t, EXCLUSION_SYNONYMS)).filter(Boolean);
  if (!excl.length) return true;
  const attrs = (Array.isArray(callerAttrs) ? callerAttrs : String(callerAttrs || '').split(','))
    .map(a => canonType(a, EXCLUSION_SYNONYMS)).filter(Boolean);
  if (!attrs.length) return true;
  return !attrs.some(a => excl.includes(a));
}

// ── Exact-problem match (partner profiles) ─────────────────────────────────
// Chris approves a profile per partner; each approved problem is one row in
// partner_situations (situation_key from situation_library, level core|can_help).
// need.problem is the caller's problem, one of those keys.
//
// Problems only a specialist can take. A partner whose profile holds nothing but
// these must not surface for a plain request: "mortgage broker" for a first rental
// used to return Newmark, whose loans start at $5M.
const SPECIALIST_PROBLEMS = new Set(['commercial_loan']);
const SPECIALIST_WORDS = /\b(commercial|apartments?|multi[- ]?family|agency|fannie|freddie|hud)\b/i;
const toAmount = (v) => {
  if (v === null || v === undefined || v === '') return 0;
  const m = String(v).toLowerCase().replace(/[$,\s]/g, '').match(/^(\d+(?:\.\d+)?)(k|m|million|thousand)?/);
  if (!m) return 0;
  const mult = !m[2] ? 1 : (m[2][0] === 'm' ? 1e6 : 1e3);
  return Number(m[1]) * mult;
};
// Decide what a partner's profile says about this request.
//   { keep, tier, closest, minNote }  tier: 2 core, 1 can_help, 0 no profile or no problem sent
// Wrong partner is worse than nobody (Chris), so a profile that does not list the
// caller's problem drops the partner. Only an urgent call may still get them, as
// the closest fit. A partner with no profile yet is matched the old way.
export function profileVerdict(rows, { problem = '', urgent = false, amount = 0, serviceWords = '', propertyType = '' } = {}) {
  const list = asArray(rows);
  const none = { keep: true, tier: 0, closest: false, minNote: '' };
  if (!list.length) return none;
  if (!problem) {
    const onlySpecialist = list.every(x => SPECIALIST_PROBLEMS.has(x.situation_key));
    const askedSpecialist = SPECIALIST_WORDS.test(serviceWords) || propertyType === 'apartments' || propertyType === 'commercial';
    return onlySpecialist && !askedSpecialist ? { ...none, keep: false } : none;
  }
  const hits = list.filter(x => x.situation_key === problem);
  if (!hits.length) return urgent ? { ...none, closest: true } : { ...none, keep: false };
  const ok = hits.filter(x => !amount || !Number(x.min_amount) || amount >= Number(x.min_amount));
  if (!ok.length) return { ...none, keep: false }; // too small for this partner, urgent or not
  const hit = ok.find(x => x.level === 'core') || ok[0];
  return { keep: true, tier: hit.level === 'core' ? 2 : 1, closest: false, minNote: hit.min_note || '' };
}

// +18015550168 -> (801) 555-0168. Anything else is returned as given.
export const prettyPhone = (p) => {
  const d = String(p || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(p || '').trim();
};

// The follow-up text block: partners by name + phone (+ website), learning
// resources by name + link. Entries with neither are left out.
export function buildSmsLinks(entries) {
  const lines = [];
  for (const r of entries || []) {
    if (!r || !r.name) continue;
    if (r.type === 'vendor') {
      const parts = [prettyPhone(r.phone), r.url].filter(Boolean);
      if (parts.length) lines.push(`- ${r.name}: ${parts.join(', ')}`);
    } else if (r.url) {
      lines.push(`- ${r.name}: ${r.url}`);
    }
  }
  return lines.length ? 'Your contacts and links:\n' + lines.join('\n') : '';
}
// Split a vendor token into whole words, dropping generic parent words so a
// match has to land on a distinguishing word (tax, landlord, real, estate...).
const wordsOf = (val) => lc(val).split(/[^a-z0-9]+/).filter(Boolean).filter(w => !PARENT_WORDS.has(w));

// Phase 3 confidence (ROUTING_SCORING_DESIGN.md): a 0-100 match_score per match,
// banded against a threshold N so Lani's "close match" claim is computed, not judged.
// N is a code constant for now (the design allows moving it to app_settings later).
const CONF_THRESHOLD = 60;
const band = (s) => s >= CONF_THRESHOLD ? 'high' : s >= CONF_THRESHOLD - 15 ? 'medium' : 'low';

// During V2 testing Chris wants TESTING fixtures INCLUDED (they are deleted
// before launch). Set FIND_EXCLUDE_TEST_RECORDS=true to exclude them again.
const EXCLUDE_TEST = process.env.FIND_EXCLUDE_TEST_RECORDS === 'true';
const cleanSentence = (v) => {
  if (!v) return '';
  const s = String(v).replace(/\s*—\s*/g, ' - ').replace(/\b(?:https?:\/\/|www\.)\S+/gi, '').replace(/\s+/g, ' ').trim();
  const first = s.split(/(?<=[.!?])\s/)[0];
  return (first || s).slice(0, 180);
};
const topicKey = (plain) => { const k = lc(plain); return KEY_BY_PLAIN[k] || k.replace(/\s+/g, '_'); };
const levelKey = (plain) => { const k = lc(plain); return LEVEL_KEY[k] || k.replace(/\s+/g, '_'); };

// ── Handler ────────────────────────────────────────────────────────────────
export default async function handler(req, res) {
  // Vapi calls this server-to-server (no Origin), so the lock never affects the
  // live tool; it stops a browser on any site from reading vendor data via the
  // old wildcard ACAO (item 4, 2026-12-21).
  setCors(req, res, 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).end();

  const toolCallId =
    req.body?.message?.toolCallList?.[0]?.id ||
    req.body?.message?.toolCalls?.[0]?.id ||
    req.body?.toolCallList?.[0]?.id || null;
  const vapiCallId = req.body?.message?.call?.id || req.body?.call?.id || null;

  const reply = (obj) => {
    const result = typeof obj === 'string' ? obj : JSON.stringify(obj);
    if (toolCallId) return res.status(200).json({ results: [{ toolCallId, result }] });
    return res.status(200).json({ result });
  };

  // Bot/abuse throttle (d3). Per-IP, fail-open; skips the expensive Supabase
  // matching for a flood from one IP. Returns a soft tool result (not a 429) so a
  // throttled call never breaks mid-conversation. Vapi's low real volume stays far
  // under the limit; tune with RATE_LIMIT_* env (allowlist Vapi's IP if ever needed).
  const rl = await checkRateLimit(req, 'find-resources');
  if (rl.limited) {
    console.warn(`find-resources rate_limited ip=${rl.ip || '?'} count=${rl.count}/${rl.limit}`);
    return reply({ status: 'rate_limited', message: 'A lot of lookups are coming in right now. Please try again in a moment.' });
  }

  function extractArgs(body) {
    try {
      const a = body?.message?.toolCallList?.[0]?.function?.arguments
        || body?.message?.toolCalls?.[0]?.function?.arguments
        || body?.toolCallList?.[0]?.function?.arguments;
      if (a) return typeof a === 'string' ? JSON.parse(a) : a;
    } catch (e) {}
    return body || {};
  }

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return reply({ needs: [], error: 'not_configured',
      message: 'Resource lookup unavailable. Say the Utah REIA team will follow up with the right resources.' });
  }

  const args = extractArgs(req.body);
  let needs = Array.isArray(args.needs) ? args.needs : null;
  if (!needs) {
    // Single need passed at the top level.
    if (args.type || args.topic || args.service) needs = [args];
    else needs = [];
  }
  needs = needs.slice(0, 5); // up to 5 needs (deal stages, Chris 2026-11-10; was 3)
  if (!needs.length) {
    return reply({ needs: [], message: 'No need was specified. Ask the caller what kind of help they are looking for.' });
  }

  const headers = { 'Content-Type': 'application/json', apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` };
  const get = async (path) => {
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers });
      const j = await r.json();
      return Array.isArray(j) ? j : [];
    } catch (e) { console.error('find_resources query error on', path.split('?')[0], '-', e.message); return []; }
  };
  try {
    const results = await Promise.all(needs.map(need => resolveNeed(need, { get, headers })));
    console.log('find_resources:', JSON.stringify(results.map(r => ({ type: r.type, status: r.status, n: r.matches.length }))));

    // End-of-call capture (LANI-V2-CALL-RECORD-SPEC Part 1): cache EVERY match
    // with id/name/type/url/cost/status PLUS the needs that came back no_match or
    // needs_location, keyed by the Vapi call id. This is the exact record the
    // call-record build, educator rotation and vendor_referrals read. _url is
    // collected server-side then STRIPPED so Lani never reads a URL aloud.
    const allEntries = [];      // {id,name,type,url,cost,status}
    let educatorName = '', educatorUrl = '';
    for (const n of results) {
      // What Lani asked for, kept on every entry so the daily call review can
      // check the ask against the caller's situation (2026-11-23).
      const rq = n.requested || {};
      const asked = [rq.service || rq.topic || '', rq.city || rq.county || ''].filter(Boolean).join(' | ');
      if (n.status !== 'ok') {  // record a missing need even when Lani does not say it
        allEntries.push({ id: null, name: '', type: n.type, url: '', cost: '', status: n.status, asked });
      }
      for (const m of n.matches) {
        const url = m._url || '';
        const entry = { id: m.id, name: m.name, type: n.type, url, cost: m.cost, status: 'ok', asked, closest_fit: !!m.closest_fit };
        // Vendors carry their phone (every partner has one; few have a website)
        // and the service Lani asked for, so the follow-up text can deliver the
        // partner and ghl-sync can write the referral log (Chris, 2026-11-23).
        if (n.type === 'vendor') {
          entry.phone = m._phone || '';
          entry.service = (n.requested && n.requested.service) || '';
        }
        allEntries.push(entry);
        if (n.type === 'educator' && !educatorName) { educatorName = m.name; educatorUrl = url; }
        delete m._url;
        delete m._phone;
      }
    }
    if (vapiCallId && allEntries.length) {
      // Merge, do not overwrite: a second find_resources call in the same call
      // unions with the first (dedupe by type + id/name/status).
      let prior = [], priorName = '', priorUrl = '';
      try {
        const rows = await get(`voice_agent_stack_links?vapi_call_id=eq.${encodeURIComponent(vapiCallId)}&select=links,educator_name,educator_url&limit=1`);
        if (rows[0]) { prior = Array.isArray(rows[0].links) ? rows[0].links : []; priorName = rows[0].educator_name || ''; priorUrl = rows[0].educator_url || ''; }
      } catch (e) {}
      const keyOf = (m) => (m.type || '') + '|' + (m.id || m.name || m.status || '');
      const merged = [...prior];
      const seen = new Set(prior.map(keyOf));
      for (const m of allEntries) if (!seen.has(keyOf(m))) { seen.add(keyOf(m)); merged.push(m); }
      const edName = priorName || educatorName, edUrl = priorUrl || educatorUrl;
      // Before 2026-11-23 only items with a URL reached the text, so partners
      // (8 of 102 have a website, none of the TESTING ones) never reached the
      // caller even though Lani promises their contact details.
      const smsLinks = buildSmsLinks(merged);
      try {
        await fetch(`${SUPABASE_URL}/rest/v1/voice_agent_stack_links?on_conflict=vapi_call_id`, {
          method: 'POST',
          headers: { ...headers, Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify({
            vapi_call_id: vapiCallId, sms_links: smsLinks, links: merged,
            educator_name: edName, educator_url: edUrl, mode: 'find_resources'
          })
        });
      } catch (e) { console.error('find_resources stack-links cache error:', e.message); }
    }

    return reply({ needs: results });
  } catch (e) {
    console.error('find_resources error:', e.message);
    return reply({ needs: [], error: 'exception',
      message: 'Resource lookup hit an error. Say the Utah REIA team will follow up with the right resources.' });
  }

  // ── Per-need resolver ──────────────────────────────────────────────────
  async function resolveNeed(need, ctx) {
    const type = lc(need.type) || inferType(need);
    const requested = {
      topic: need.topic || '', level: need.level || '', service: need.service || '',
      city: need.city || '', county: need.county || '', state: need.state || '',
      property_type: need.property_type || '', project_type: need.project_type || '',
      rental_type: need.rental_type || '', property_attributes: need.property_attributes || '',
      problem: need.problem || ''
    };
    const tKey = need.topic ? topicKey(need.topic) : '';
    const lKey = need.level ? levelKey(need.level) : '';
    const related = COMMERCIAL_ASSETS.has(tKey) ? ['commercial'] : [];

    const base = { type, requested };
    const mk = (status, matches = [], note = '') => ({ ...base, status, matches, note });

    if (type === 'vendor') return resolveVendor(need, { tKey, lKey, requested, mk, ...ctx });
    if (type === 'event')  return resolveEvent({ tKey, related, mk, ...ctx });
    if (type === 'utah_reia' || type === 'utah reia' || type === 'reia') return resolveReia({ need, tKey, mk, ...ctx });
    // educator | class | tool all match on topic + level directly.
    return resolveLearning(type, { tKey, lKey, related, mk, ...ctx });
  }

  // ── Utah REIA resources (these LEAD) ───────────────────────────────────
  async function resolveReia({ need, tKey, mk, get }) {
    const rows = await get('reia_resources?is_active=eq.true&order=priority.asc&select=resource_key,title,voice_description,access,serves_needs,serves_problems,priority,url');
    const want = lc(need.service || need.topic || '');
    const wantKey = tKey || topicKey(need.service || '');
    const scored = rows.map(r => {
      const hay = [...asArray(r.serves_needs), ...asArray(r.serves_problems)].map(lc);
      let s = 100 - (r.priority || 0); // priority leads; these are the house resources
      if (wantKey && hay.some(h => h === wantKey || h.includes(wantKey) || wantKey.includes(h))) s += 50;
      else if (want && (lc(r.title).includes(want) || hay.some(h => h.includes(want)))) s += 20;
      return { r, s };
    }).sort((a, b) => b.s - a.s).slice(0, 2);
    const matches = scored.map(({ r }) => {
      const hay = [...asArray(r.serves_needs), ...asArray(r.serves_problems)].map(lc);
      const hit = (wantKey && hay.some(h => h === wantKey || h.includes(wantKey) || wantKey.includes(h)))
        || (want && lc(r.title).includes(want));
      const score = hit ? 90 : 55; // Utah REIA resources lead; high only when the need matches, else medium
      return {
        id: r.resource_key || r.title, name: r.title,
        description: cleanSentence(r.voice_description), cost: accessWord(r.access),
        booking_link: Boolean(r.url), closest_fit: false,
        match_score: score, confidence: band(score),
        _url: r.url || ''
      };
    });
    return matches.length ? mk('ok', matches) : mk('no_match');
  }

  // ── Educators / classes / tools (topic must match; level must include) ──
  async function resolveLearning(type, { tKey, lKey, related, mk, get }) {
    const cfg = {
      educator: { table: 'ghl_educators_mentors', name: 'educators_name', url: 'educators_url', select: 'ghl_record_id,educators_name,educational_topics,educational_level,commercial_asset_types,educators_url' },
      class:    { table: 'ghl_educational_courses', name: 'course_name', url: 'education_url', select: 'ghl_record_id,course_name,educational_topics,educational_level,commercial_asset_types,education_url,video_url,paid_education,membership_required' },
      tool:     { table: 'ghl_tools_resources', name: 'resource_title', url: 'resource_url', select: 'ghl_record_id,resource_title,educational_topics,educational_level,resource_url,resource_url_nonmember,paid_resource,membership_required' }
    }[type];
    if (!cfg) return mk('no_match');

    // Match across EVERY record (spec 4b: no subset). Pull active, filter in JS so
    // exact-vs-related topic and "no level set = any level" are handled precisely.
    const rows = await get(`${cfg.table}?is_active=eq.true&select=${cfg.select}&limit=200`);

    // Educator rotation (LANI-V2-CALL-RECORD-SPEC Part 1): among equally-good
    // educators, prefer the one recommended least recently, by scanning the
    // find_resources cache for educator IDs. Never-recommended sort first.
    const eduLastRec = new Map();
    if (type === 'educator') {
      try {
        const cache = await get('voice_agent_stack_links?select=links,created_at&order=created_at.desc&limit=500');
        for (const row of cache) {
          const t = Date.parse(row.created_at || 0) || 0;
          for (const m of (Array.isArray(row.links) ? row.links : [])) {
            if (m && m.type === 'educator' && m.id && (!eduLastRec.has(m.id) || t > eduLastRec.get(m.id))) eduLastRec.set(m.id, t);
          }
        }
      } catch (e) {}
    }

    const scored = [];
    for (const r of rows) {
      // Test fixtures: excluded only when FIND_EXCLUDE_TEST_RECORDS is set. During
      // V2 testing they are included (Chris's request); deleted in GHL before launch.
      if (EXCLUDE_TEST && isTestRecord(r[cfg.name])) continue;
      const topics = asArray(r.educational_topics).map(lc);
      const levels = asArray(r.educational_level).map(lc);
      let s = 0, closest = false;
      if (tKey) {
        if (topics.includes(tKey)) s += 50;                       // exact topic beats related
        else if (related.length && related.some(t => topics.includes(t))) { s += 25; closest = true; }
        else continue;                                            // topic required: no topic match => skip
      }
      // Level must include the caller's level; no level set = any level (no penalty).
      if (lKey) { if (levels.includes(lKey)) s += 25; else if (levels.length) continue; }
      // Free beats paid when fit is equal.
      const paid = r.paid_resource === true || r.paid_education === true;
      const members = r.membership_required === true;
      s += paid ? 0 : members ? 5 : 10;
      // Phase 3 match score (0-100): topic 50 exact / 25 related, level 25.
      let earned = 0, mx = 0;
      if (tKey) { mx += 50; earned += topics.includes(tKey) ? 50 : 25; }
      if (lKey) { mx += 25; earned += (levels.includes(lKey) || levels.length === 0) ? 25 : 0; }
      const score100 = mx ? Math.round(earned / mx * 100) : 70;
      scored.push({ r, s, closest, score100, paid,
        spec: topics.length || 99, // fewer topics tagged = more on-point for the asked topic
        last: type === 'educator' ? (eduLastRec.get(r.ghl_record_id) ?? 0) : 0, rnd: Math.random() });
    }
    // Score first; then (educators) least-recently-recommended so they rotate;
    // then the most on-point resource (fewest extra topics); then random. A
    // multi-topic bundle that merely carries the asked topic must not outrank a
    // resource dedicated to it (949: a 3-topic forms bundle behind a calculator).
    scored.sort((a, b) => {
      if (b.s !== a.s) return b.s - a.s;
      if (type === 'educator' && a.last !== b.last) return a.last - b.last;
      if (a.spec !== b.spec) return a.spec - b.spec;
      return a.rnd - b.rnd;
    });
    // Tools lead with free / member-included resources. A paid tool (often a
    // payment-link legal-forms bundle tagged with several strategies) surfaces
    // only when NO free or member tool fits the asked topic, never as filler
    // behind a free calculator (bug 949: a "fix and flip" ask put the Lease
    // Option Legal Forms payment link in the SMS behind the Fix & Flip Calculator).
    // A topic with no free tool (e.g. creative_financing) still gets its paid forms.
    let pool = scored;
    if (type === 'tool' && scored.some(x => !x.paid)) pool = scored.filter(x => !x.paid);
    const top = pool.slice(0, 2).map(({ r, closest, score100 }) => {
      // A class with a video_url is a recording of a past event (Chris, 2026-10-16):
      // Lani introduces it as a replay so the caller knows it is not a live class.
      const isReplay = type === 'class' && Boolean(r.video_url);
      const topicWords = asArray(r.educational_topics)
        .map(t => PLAIN_WORDS[t] || String(t).replace(/__/g, ' ').replace(/_/g, ' '))
        .slice(0, 2).join(' and ') || 'real estate investing';
      const link = type === 'class' ? (r.education_url || r.video_url) : r[cfg.url];
      return {
        id: r.ghl_record_id, name: r[cfg.name],
        description: isReplay ? `A replay of a past Utah REIA event on ${topicWords}.`
                              : topicSentence(r.educational_topics, type),
        // All Utah REIA educators and mentors are paid (Chris, 2026-10-21); they
        // carry no cost field so costWord would default them to free.
        cost: type === 'educator' ? 'paid' : costWord(r),
        booking_link: Boolean(link),
        closest_fit: closest,
        match_score: score100, confidence: band(score100),
        _url: link || '',
        ...(isReplay ? { format: 'event_replay' } : {})
      };
    });
    return top.length ? mk('ok', top, top.some(m => m.closest_fit) ? 'closest_fit' : '') : mk('no_match');
  }

  // ── Events (today or later; match by topic or networking) ──────────────
  async function resolveEvent({ tKey, related, mk, get }) {
    const today = new Date().toISOString().slice(0, 10);
    const rows = await get(`ghl_upcoming_events?is_active=eq.true&event_date=gte.${today}&order=event_date.asc&limit=20&select=id,event_title,event_subtitle,event_date,event_time,event_location,speaker_name,strategies,event_type,registration_url`);
    const wanted = [tKey, ...related].filter(Boolean);
    const pick = rows.filter(e => {
      const strats = asArray(e.strategies).map(lc);
      if (!strats.length) return true; // open to everyone
      if (!wanted.length) return true;
      return wanted.some(w => strats.some(s => s === w || s.includes(w) || w.includes(s)));
    });
    // No "any event" fallback (Chris, 2026-10-16): if nothing matches the topic
    // (and no open-to-everyone events), return no_match rather than an arbitrary event.
    const list = pick.slice(0, 2).map(e => {
      const strats = asArray(e.strategies).map(lc);
      const hit = wanted.length && strats.some(s => wanted.some(w => s === w || s.includes(w) || w.includes(s)));
      const score = hit ? 82 : 48; // topic match = high; a fallback/open event = medium, not high
      return {
        id: e.id, name: e.event_title,
        description: cleanSentence([e.event_subtitle, e.event_date, e.event_time, e.event_location].filter(Boolean).join(' ')),
        cost: 'first event free', booking_link: Boolean(e.registration_url), closest_fit: false,
        match_score: score, confidence: band(score),
        _url: e.registration_url || ''
      };
    });
    return list.length ? mk('ok', list) : mk('no_match');
  }

  // ── Vendors (service + area; specialty-first; least-recently-referred) ──
  async function resolveVendor(need, { requested, mk, get, headers }) {
    const serviceWords = lc(need.service || need.topic);
    const callerState = (need.state || 'UT').toUpperCase();
    let callerCounty = lc(need.county).replace(/\s+/g, '_');
    if (callerCounty && !callerCounty.endsWith('_county')) callerCounty += '_county';
    const callerCity = lc(need.city);
    // 961: caller's stated property/project type (contractors & PMs), folded to tokens.
    const wantPropType = canonType(need.property_type, PROPERTY_TYPE_SYNONYMS);
    const wantProjType = canonType(need.project_type, PROJECT_TYPE_SYNONYMS);
    const wantRentalType = canonType(need.rental_type, RENTAL_TYPE_SYNONYMS);  // 975: PMs
    const callerAttrs = need.property_attributes;                               // 975: hoa / student_housing (dormant until chat 5 sends it)
    const isLocalType = LOCAL_SERVICE_HINTS.some(h => serviceWords.includes(h))
      && ![...rolesOf(serviceWords)].some(r => STATEWIDE_ROLES.has(r));
    const isStateScoped = STATE_SCOPED_HINTS.some(h => serviceWords.includes(h));

    // A local service with no location: stop and ask (spec section 4).
    if (isLocalType && !callerCounty && !callerCity) {
      return mk('needs_location', [], 'needs_location: ask the caller which city or county, then look up again.');
    }

    const vendors = await get(`ghl_vendor_resources?is_active=eq.true&enroll_vendor_match=eq.true&approval_status=eq.Approved&limit=200&select=ghl_record_id,company_name,business_description,company_website,company_phone,company_city,company_state,funding_financial,loan_product,deals_opportunities,team_vendors,attorney_subclass,operations,development_land,education_tech_tools,contractor_speciality,other_contractor,other_vendor_services,service_counties,service_areas,service_zip_codes,serves_statewide,serves_national,property_types,project_types,rental_types,exclusions`);

    // Approved partner profiles, and which problems count as urgent. Both fail
    // open: with no rows every partner is matched the old way.
    const [profileRows, problemRows] = await Promise.all([
      get('partner_situations?is_active=eq.true&select=*&limit=2000'),
      get('situation_library?is_active=eq.true&select=key,urgent&limit=500')
    ]);
    const profiles = new Map();
    for (const row of profileRows) {
      const id = row.ghl_vendor_resource_id; if (!id) continue;
      if (!profiles.has(id)) profiles.set(id, []);
      profiles.get(id).push(row);
    }
    // An unknown key is ignored rather than allowed to drop every profiled partner.
    const askedProblem = lc(need.problem);
    const problemRow = problemRows.find(x => x.key === askedProblem);
    const problem = problemRow ? askedProblem : '';
    if (askedProblem && !problem) console.warn('find_resources unknown problem key:', askedProblem.slice(0, 60));
    const urgent = need.urgent === true || problemRow?.urgent === true;
    const amount = toAmount(need.amount);

    // Referral recency for least-recently-referred ordering (spec section 4).
    const refs = await get('vendor_referrals?select=vendor_ghl_record_id,referral_delivered_at,created_at&order=created_at.desc&limit=1000');
    const lastRef = new Map();
    for (const r of refs) {
      const id = r.vendor_ghl_record_id; if (!id) continue;
      const t = Date.parse(r.referral_delivered_at || r.created_at || 0) || 0;
      if (!lastRef.has(id) || t > lastRef.get(id)) lastRef.set(id, t);
    }

    // Request words, split into DISTINCTIVE terms (tax, landlord, agent, painter)
    // and PARENT terms (attorney, contractor, mortgage, broker). Distinctive terms
    // carry the match; parent terms only help rank, and only a request made of
    // nothing but parent words ("mortgage broker") may match a bare parent token.
    const reqWords = serviceWords.split(/[^a-z0-9]+/).flatMap(w => (WORD_SYNONYM[w] || w).split(' '))
      .filter(w => (w.length >= 3 || SHORT_TERMS.has(w)) && !SERVICE_STOPWORDS.has(w));
    const terms = reqWords.filter(w => !PARENT_WORDS.has(w));
    const parentTerms = reqWords.filter(w => PARENT_WORDS.has(w));
    const allTerms = [...terms, ...parentTerms];
    const requestRoles = rolesOf(serviceWords);
    // Word-level match: equality or a length-guarded prefix (rental~rentals,
    // lend~lending), NOT raw substring, so glue words cannot hit inside others.
    const wordMatch = (w, t) => w === t || (t.length >= 4 && w.length >= 4 && (w.startsWith(t) || t.startsWith(w)));
    const rawWords = (val) => lc(val).split(/[^a-z0-9]+/).filter(Boolean);
    // A token is eligible only if it does not name a DIFFERENT role than the
    // request (see ROLE_OF). Tokens with no role word, or requests with no role
    // word ("title company", "tax professional"), are unaffected.
    const roleOk = (val) => {
      if (!requestRoles.size) return true;
      // A subtype tagged with its parent ("entity_formation__registered_agent attorney")
      // IS that parent: its own words do not add roles (it is not an agent).
      const tagged = val.match(/ (attorney|contractor)$/);
      const tr = tagged ? new Set([tagged[1]]) : rolesOf(val);
      // A generic "lender" request is satisfied by a mortgage broker too: a caller
      // who says "DSCR lender" or "HELOC lender" wants whoever offers that loan,
      // broker or hard money. This is asymmetric on purpose - an explicit
      // "mortgage broker" request keeps role 'broker' only, so a hard-money lender
      // mis-tagged with a broker product (fha/va) is still gated out (the intent of
      // the lender-kind gating, 2026-11-24). Term coverage still requires the
      // product word to match, so "hard money lender" never returns a broker.
      return !tr.size || [...tr].some(r => requestRoles.has(r)
        || (r === 'broker' && requestRoles.has('lender')));
    };
    // Coverage of one vendor token: 0 when it is the wrong role or misses every
    // distinctive term; otherwise the share of ALL request terms it accounts for,
    // so "real estate agent" fully covered beats "real estate" alone.
    const coverage = (val, isParent) => {
      if (!allTerms.length || !roleOk(val) || !sameKind(val, serviceWords, wantPropType)) return 0;
      const ws = rawWords(val);
      const covers = (t) => ws.some(w => wordMatch(w, t));
      if (isParent) {
        // Bare parent token ("mortgage_broker" with no loan products): it must
        // cover every parent word the request used, and it scores on its share.
        if (!parentTerms.length || !parentTerms.every(covers)) return 0;
        return parentTerms.length / allTerms.length;
      }
      if (terms.length && !terms.some(covers)) return 0;
      if (!terms.length) return 0; // parent-only request: subtypes need a distinctive word
      return allTerms.filter(covers).length / allTerms.length;
    };
    // Other Vendor Services is free text for work with no GHL option yet (weed
    // control, sewer camera inspection). One listed item must cover EVERY word of
    // the request, and these partners are used only when nobody matched on a real
    // service field (they are removed below otherwise).
    const FILLER = new Set(['care', 'work']);
    const otherServicesHit = (text) => {
      const want = allTerms.filter(t => !FILLER.has(t));
      if (!want.length) return false;
      return String(text || '').split(/[,;\n]/).map(x => lc(x)).filter(Boolean)
        .some(item => roleOk(item) && sameKind(item, serviceWords, wantPropType) && want.every(t => rawWords(item).some(w => wordMatch(w, t))));
    };
    const scored = [];
    for (const v of vendors) {
      // Stopgap test exclusion: spec wants a real flag, but no is_test column
      // exists yet (flagged to Chris). Exclude by name until the flag lands.
      if (EXCLUDE_TEST && isTestRecord(v.company_name)) continue;

      // Specialty-first: subtype columns first, then category columns. Gap fields
      // (other_contractor, other_vendor_services) are NOT matched. Attorney
      // subclasses and contractor specialties carry their parent role implicitly
      // ("entity_formation__registered_agent" is an attorney, not an agent).
      const clean = (arr) => arr.map(lc).filter(Boolean);
      const specialty = clean(VENDOR_MATCH_TEXT_COLS.flatMap(c => String(v[c] || '').split(',')));
      const attorneySub = clean(asArray(v.attorney_subclass));
      const loanProducts = clean(asArray(v.loan_product));
      // loan_product carries no role of its own, so a product tagged on a hard money
      // lender would otherwise match a "mortgage broker" request. Bug (2026-11-24):
      // an FHA/VA mortgage-broker ask returned Bridge Loan TESTING, a hard money
      // lender wrongly tagged fha/va, and Lani called it a mortgage broker. Tie each
      // loan product to the vendor's actual lender kind (mortgage_broker -> broker,
      // hard money / private lender -> lender) so roleOk gates it: a "mortgage broker"
      // request now drops hard-money lenders. A request with no role word still
      // matches (closest fit), and brokers are unaffected (none carry fha/va today).
      const funding = clean(asArray(v.funding_financial));
      const lenderRoleWord = funding.includes('mortgage_broker') ? 'broker'
        : funding.some(t => /lender|lending|money/.test(t)) ? 'lender'
        : funding.some(t => /broker/.test(t)) ? 'broker'
        : '';
      const subtypeVals = [
        ...specialty.filter(t => !PARENT_TOKENS.has(t)).map(t => t + ' contractor'),
        ...attorneySub.filter(t => !PARENT_TOKENS.has(t)).map(t => t + ' attorney'),
        ...loanProducts.filter(t => !PARENT_TOKENS.has(t)).map(t => lenderRoleWord ? (t + ' ' + lenderRoleWord) : t)
      ];
      // attorney_subclass and loan_product are sub-types (matched above with their
      // parent role), so they are not counted again as untagged category values.
      const catAll = clean(VENDOR_MATCH_ARRAY_COLS.filter(c => c !== 'attorney_subclass' && c !== 'loan_product').flatMap(c => asArray(v[c])));
      const categoryVals = catAll.filter(t => !PARENT_TOKENS.has(t));
      // Spec 4b: a parent value is not matchable when the vendor has a sub-type
      // in that family. A vendor tagged only "mortgage_broker" (no loan_product
      // data, which is every broker today) can still match "mortgage broker".
      const familyEmpty = { mortgage_broker: !loanProducts.length, attorney: !attorneySub.length, contractor: !specialty.length };
      // A request that is ONLY "mortgage broker" (no product named) matches every
      // broker, tagged or not; otherwise brokers with loan products would vanish
      // from a plain broker request once loan_product is populated (2026-11-19).
      const parentVals = catAll.filter(t => PARENT_TOKENS.has(t) && (familyEmpty[t] || (t === 'mortgage_broker' && !terms.length)));

      let svcScore = 0;
      const best = (vals, isParent) => vals.reduce((m, val) => Math.max(m, coverage(val, isParent)), 0);
      const subCov = best(subtypeVals, false), catCov = best(categoryVals, false), parCov = best(parentVals, true);
      // Does a value cover a request word that is not just the role ("lender")?
      // Used to drop role-only matches when a sub-type matched the product asked for.
      const nonRoleTerms = terms.filter(t => !ROLE_OF[t]);
      const hitsNonRole = (vals) => vals.some(val => roleOk(val) && nonRoleTerms.some(t => rawWords(val).some(w => wordMatch(w, t))));
      let cov = 0, viaParent = false, specific = false, viaOther = false;
      if (!serviceWords) svcScore = 1;                 // no service specified: any vendor
      else if (subCov > 0 && subCov >= catCov) { svcScore = 50; cov = subCov; specific = hitsNonRole(subtypeVals); }   // specialty-first
      else if (catCov > 0 && catCov >= parCov) { svcScore = 30; cov = catCov; specific = hitsNonRole(categoryVals); }
      else if (parCov > 0) { svcScore = 30; cov = parCov; viaParent = terms.length > 0; }
      else if (otherServicesHit(v.other_vendor_services)) { svcScore = 30; cov = 1; viaOther = true; } // Chris, 2026-12-29
      else continue;                                   // spec 4b: never fall through to unfiltered
      // Ranking only: coverage dominates; specialty-vs-category is the tiebreak.
      const rankSvc = Math.round(cov * 100) + (svcScore >= 50 ? 10 : 0);

      // 961: property-type / project-type gate for contractors & PMs. A vendor
      // tagged in the field must match the caller's stated type; an untagged
      // vendor stays in the general pool. Non-contractor vendors carry no tags,
      // so they are unaffected.
      if (!typeGateOk(v.property_types, wantPropType, PROPERTY_TYPE_SYNONYMS)) continue;
      if (!typeGateOk(v.project_types, wantProjType, PROJECT_TYPE_SYNONYMS)) continue;
      // 975: property-manager rental-type gate (same shape) + partner exclusions.
      if (!typeGateOk(v.rental_types, wantRentalType, RENTAL_TYPE_SYNONYMS)) continue;
      if (!exclusionGateOk(v.exclusions, callerAttrs)) continue;

      const verdict = profileVerdict(profiles.get(v.ghl_record_id),
        { problem, urgent, amount, serviceWords, propertyType: wantPropType });
      if (!verdict.keep) continue;

      // Area match (reuse vendors.js logic shape).
      let geo = 0;
      if (v.serves_national) geo = 5;
      else if (v.serves_statewide && callerState === 'UT') geo = 4;
      else if (callerCounty) {
        if (asArray(v.service_counties).some(c => lc(c) === callerCounty)) geo = 9;
        else if (asArray(v.service_counties).length) continue; // serves other counties only
        else geo = 3; // no area data yet — keep at low score (transition-safe)
      } else if (callerCity && asArray(v.service_areas).some(a => lc(a).includes(callerCity))) geo = 7;
      else if (!callerCounty && !callerCity) geo = 3; // no location given
      // TESTING vendors have no Area Serviced (it can't be set through the GHL
      // connector), so by default, during testing, treat them as serving all of
      // Utah (Chris). To test an area NO-match: set the test vendor's company_city
      // to the city or county it serves and it is scoped to that area instead of
      // statewide. company_city is editable in GHL, survives the daily cron, is not
      // shown to callers, and is not otherwise used in matching. Empty = statewide.
      if (!EXCLUDE_TEST && isTestRecord(v.company_name) && callerState === 'UT') {
        const testArea = lc(v.company_city);
        if (!testArea) {
          geo = Math.max(geo, 4);                        // no test area set: serve all of UT
        } else {
          const countyBare = callerCounty ? callerCounty.replace(/_county$/, '').replace(/_/g, ' ') : '';
          const areaHit =
            (callerCity && (testArea.includes(callerCity) || callerCity.includes(testArea))) ||
            (countyBare && (testArea.includes(countyBare) || countyBare.includes(testArea)));
          geo = areaHit ? Math.max(geo, 9) : 0;          // out of its area -> no_match by area
        }
      }
      if (geo === 0) continue;

      const id = v.ghl_record_id;
      // Phase 3 match score (0-100): service 50 specialty / 30 category, area up to 20.
      let earned = 0, mx = 0;
      if (serviceWords) { mx += 50; earned += svcScore >= 50 ? 50 : (svcScore >= 30 ? 30 : 0); }
      mx += 20; earned += geo >= 9 ? 20 : (geo >= 7 ? 16 : (geo >= 4 ? 12 : 5));
      const score100 = Math.round(earned / mx * 100);
      scored.push({ v, cov, viaParent, viaOther, tier: verdict.tier, profileClosest: verdict.closest, minNote: verdict.minNote, isSub: svcScore >= 50, specific, score: rankSvc + geo, last: lastRef.get(id) ?? 0, rnd: Math.random(), score100, isTest: isTestRecord(v.company_name) });
    }

    if (scored.some(x => !x.viaOther && !x.isTest)) {
      for (let i = scored.length - 1; i >= 0; i--) if (scored[i].viaOther) scored.splice(i, 1);
    }
    // An approved profile for this exact problem beats wording: these partners are
    // exempt from the wording-based drops below.
    // A specific sub-type match (a broker tagged with the loan product asked for)
    // beats a generic parent match ("closest fit"), so drop the generic ones when
    // a specific one exists (2026-11-19, loan products).
    // Same idea for role-only matches: when a sub-type matched the product word
    // ("SBA lender" -> a broker tagged sba), a vendor that matched only on the
    // role word ("lender" -> any hard money lender) is a different kind of help.
    if (scored.some(x => x.isSub && !x.viaParent)) {
      for (let i = scored.length - 1; i >= 0; i--) if (scored[i].viaParent && !scored[i].tier) scored.splice(i, 1);
    }
    if (scored.some(x => x.isSub && x.specific)) {
      for (let i = scored.length - 1; i >= 0; i--) if (!scored[i].specific && !scored[i].tier) scored.splice(i, 1);
    }
    // Drop weak partial matches: a vendor whose service coverage is under half of
    // the best one is a different kind of help, not a second option.
    const bestCov = scored.reduce((m, x) => Math.max(m, x.cov || 0), 0);
    for (let i = scored.length - 1; i >= 0; i--) if (bestCov && !scored[i].tier && (scored[i].cov || 0) < bestCov / 2) scored.splice(i, 1);
    // Rank real enrolled partners strictly above TESTING fixtures (1063: card 81
    // had Insurance TESTING outrank Mariah on geo/recency). A fixture only
    // surfaces when no real partner matches the need. No-op at go-live, when
    // FIND_EXCLUDE_TEST_RECORDS drops TESTING records from the pool entirely.
    // Then by match score, least-recently-referred, and a random tiebreak.
    scored.sort((a, b) =>
      (a.isTest ? 1 : 0) - (b.isTest ? 1 : 0)
      || (a.profileClosest ? 1 : 0) - (b.profileClosest ? 1 : 0) // urgent closest fits come last
      || b.tier - a.tier                                          // core, then can help, then no profile
      || b.score - a.score || a.last - b.last || a.rnd - b.rnd);
    const outOfUtah = callerState && callerState !== 'UT';
    const top = scored.slice(0, 2).map(({ v, score100, viaParent, tier, profileClosest, minNote }) => ({
      id: v.ghl_record_id, name: v.company_name,
      description: cleanSentence(v.business_description),
      // Matched only on the parent kind (a general mortgage broker or contractor
      // for a more specific ask): Lani says "the closest fit I have".
      cost: 'partner', booking_link: false, closest_fit: profileClosest || (!!viaParent && !tier),
      match_score: score100, confidence: band(score100),
      _url: v.company_website || '',
      _phone: v.company_phone || '',
      ...(minNote ? { minimum: minNote } : {}),
      ...(outOfUtah && isStateScoped ? { coverage_warning: `may not cover ${callerState}` } : {})
    }));
    return top.length ? mk('ok', top, outOfUtah && isStateScoped ? 'out_of_state_coverage' : '') : mk('no_match');
  }
}

// ── small helpers (module scope) ───────────────────────────────────────────
function inferType(need) {
  if (need.service) return 'vendor';
  return 'utah_reia';
}
function accessWord(access) {
  const a = lc(access);
  if (!a) return 'free';
  if (a.includes('member')) return 'free for members';
  if (a.includes('paid') || a.includes('$')) return 'paid';
  if (a.includes('free') || a.includes('public') || a.includes('join')) return 'free';
  return a;
}
function costWord(r) {
  if (r.paid_education === true || r.paid_resource === true) return 'paid';
  if (r.membership_required === true) return 'free for members';
  return 'free';
}
function topicSentence(topics, type) {
  const words = asArray(topics).map(t => (PLAIN_WORDS[t] || String(t).replace(/__/g, ' ').replace(/_/g, ' '))).slice(0, 2);
  const subject = words.join(' and ') || (type === 'educator' ? 'real estate investing' : 'investing');
  if (type === 'educator') return `Mentorship on ${subject}.`;
  if (type === 'class') return `A class on ${subject}.`;
  return `A tool for ${subject}.`;
}
