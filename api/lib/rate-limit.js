/**
 * rate-limit.js — per-IP fixed-window rate limiting (item 722)
 *
 * member-lookup returns member PII (name, membership, stage, strategies, past
 * call recommendations) from just a phone number, with no auth. The widget needs
 * that, so a shared secret is not an option (it would be visible in client JS).
 * The realistic defense against enumerating phone numbers to harvest the member
 * base is per-IP rate limiting, backed by a small Supabase counter table.
 *
 * FAIL-OPEN BY DESIGN: every error path returns { limited: false }. A limiter
 * outage, a missing env var, or a bad response must never block a real caller's
 * member recognition. The cost of a false negative (one extra lookup slips
 * through) is far lower than a false positive (a real caller treated as new).
 *
 * Tunable with env vars so acceptable exposure can change with no code deploy:
 *   RATE_LIMIT_MAX          max requests per IP per window   (default 60)
 *   RATE_LIMIT_WINDOW_SECS  window length in seconds         (default 600)
 *   RATE_LIMIT_ALLOW_IPS    comma-separated IPs to exempt    (default none)
 *   RATE_LIMIT_DISABLED     "true" turns the limiter off     (default off)
 *
 * Residual limit: per-IP limiting does not stop an attacker rotating IPs. That
 * ceiling is inherent to an unauthenticated endpoint the browser must call; see
 * tracker item 722.
 */

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;

function clientIp(req) {
  const xff = (req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || (req.headers?.['x-real-ip'] || '').trim() || '';
}

/**
 * @returns {Promise<{limited:boolean, ip?:string, count?:number, limit?:number, reason?:string}>}
 */
export async function checkRateLimit(req, endpoint) {
  try {
    if (String(process.env.RATE_LIMIT_DISABLED).toLowerCase() === 'true') {
      return { limited: false, reason: 'disabled' };
    }
    if (!SUPABASE_URL || !SUPABASE_KEY) return { limited: false, reason: 'no-store' };

    const ip = clientIp(req);
    if (!ip) return { limited: false, reason: 'no-ip' };

    const allow = (process.env.RATE_LIMIT_ALLOW_IPS || '').split(',').map(s => s.trim()).filter(Boolean);
    if (allow.includes(ip)) return { limited: false, reason: 'allowlist', ip };

    const max = parseInt(process.env.RATE_LIMIT_MAX, 10) || 60;
    const windowSecs = parseInt(process.env.RATE_LIMIT_WINDOW_SECS, 10) || 600;
    const nowSec = Math.floor(Date.now() / 1000);
    const windowEpoch = nowSec - (nowSec % windowSecs);
    const windowStartIso = new Date(windowEpoch * 1000).toISOString();
    const bucket = ip + '|' + endpoint + '|' + windowEpoch;

    const resp = await fetch(SUPABASE_URL + '/rest/v1/rpc/rl_increment', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': SUPABASE_KEY,
        'Authorization': 'Bearer ' + SUPABASE_KEY
      },
      body: JSON.stringify({ p_bucket: bucket, p_ip: ip, p_endpoint: endpoint, p_window: windowStartIso })
    });
    if (!resp.ok) return { limited: false, reason: 'rpc-' + resp.status, ip };

    const count = Number(await resp.json());
    if (!Number.isFinite(count)) return { limited: false, reason: 'bad-count', ip };

    // Opportunistic cleanup so the counter table stays bounded (fire and forget).
    if (Math.random() < 0.02) {
      const cutoff = new Date(Date.now() - 86400000).toISOString();
      fetch(SUPABASE_URL + '/rest/v1/rate_limit_counters?window_start=lt.' + encodeURIComponent(cutoff), {
        method: 'DELETE',
        headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + SUPABASE_KEY, 'Prefer': 'return=minimal' }
      }).catch(() => {});
    }

    return { limited: count > max, count, limit: max, ip };
  } catch (e) {
    return { limited: false, reason: 'exception', error: e.message };
  }
}
