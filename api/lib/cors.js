/**
 * cors.js — shared CORS allowlist for browser-facing Lani endpoints.
 *
 * Item 4 (2026-12-21, Chris-approved): lock Lani's server to our own sites.
 * Reflect only known origins — the Lani widget host and utahreia.org — so a
 * disallowed cross-site caller gets no Access-Control-Allow-Origin and the
 * browser blocks the read. Server-to-server callers (Vapi tool calls, crons)
 * send no Origin header and are unaffected. Tunable via CORS_ALLOW_ORIGINS
 * (comma-separated list). Mirrors the inline setCors in member-lookup.js
 * (item 722) so there is one allowlist, read from one env var, across the app.
 */
const ALLOWED_ORIGINS = (process.env.CORS_ALLOW_ORIGINS
  || 'https://voice-agent-ai-nu.vercel.app,https://utahreia.org,https://www.utahreia.org')
  .split(',').map(s => s.trim()).filter(Boolean);

/**
 * Set CORS response headers, reflecting the request Origin only when it is on
 * the allowlist. Pass the methods this endpoint serves (default both).
 */
export function setCors(req, res, methods = 'GET, POST, OPTIONS') {
  const origin = req.headers?.origin || '';
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

export { ALLOWED_ORIGINS };
