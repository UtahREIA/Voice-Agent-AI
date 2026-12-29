// Tests the shared CORS allowlist (api/lib/cors.js, item 4).
// Reflect only our own origins; a disallowed cross-site origin gets no ACAO;
// a server-to-server caller (no Origin) gets no ACAO and is unaffected.
import assert from 'node:assert';
import { setCors, ALLOWED_ORIGINS } from '../api/lib/cors.js';

function mockRes() {
  const headers = {};
  return {
    headers,
    setHeader(k, v) { headers[k.toLowerCase()] = v; }
  };
}
function run(origin) {
  const req = { headers: origin === undefined ? {} : { origin } };
  const res = mockRes();
  setCors(req, res, 'POST, OPTIONS');
  return res.headers;
}

let failed = 0;
function check(name, cond) {
  if (cond) { console.log('ok   ' + name); }
  else { console.log('FAIL ' + name); failed++; }
}

// Default allowlist is the widget host + utahreia.org (+ www), no GHL funnel.
check('allowlist = widget host + utahreia.org (+ www)',
  JSON.stringify(ALLOWED_ORIGINS) === JSON.stringify([
    'https://voice-agent-ai-nu.vercel.app',
    'https://utahreia.org',
    'https://www.utahreia.org'
  ]));

const widget = run('https://voice-agent-ai-nu.vercel.app');
check('allowed origin is reflected', widget['access-control-allow-origin'] === 'https://voice-agent-ai-nu.vercel.app');
check('allowed origin sets Vary: Origin', widget['vary'] === 'Origin');

const site = run('https://utahreia.org');
check('utahreia.org is reflected', site['access-control-allow-origin'] === 'https://utahreia.org');

const evil = run('https://evil.example.com');
check('disallowed origin gets no ACAO', evil['access-control-allow-origin'] === undefined);
check('disallowed origin still sets Allow-Methods', evil['access-control-allow-methods'] === 'POST, OPTIONS');

const s2s = run(undefined);
check('server-to-server (no Origin) gets no ACAO', s2s['access-control-allow-origin'] === undefined);

assert.strictEqual(failed, 0, failed + ' CORS check(s) failed');
console.log('\nall passed');
