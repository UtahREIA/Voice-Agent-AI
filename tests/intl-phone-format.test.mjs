// Guards the widget's formatPhoneNumber (public/index-new.html) so it never
// again slices an international number to the last 10 digits in US format.
// Lani v17 reads the country code, so a +-prefixed / long number must survive.
// The function lives inline in the HTML, so we extract its source and run it.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', 'public', 'index-new.html'), 'utf8');
const m = html.match(/function formatPhoneNumber\(raw\)\s*\{[\s\S]*?\n {2}\}/);
assert.ok(m, 'formatPhoneNumber(raw) not found in public/index-new.html');
const formatPhoneNumber = new Function('return (' + m[0] + ')')();

const cases = [
  ['6505551234', '(650) 555-1234', 'US 10-digit -> pretty US format'],
  ['16505551234', '(650) 555-1234', 'US 1+10 (dictated) -> pretty US format'],
  ['+44 20 7946 0958', '+442079460958', 'UK typed with + -> kept, country code intact'],
  ['442079460958', '442079460958', 'UK dictated digits-only -> country code kept, not truncated'],
  ['+1 (650) 555-1234', '+16505551234', 'US with + -> kept verbatim (not reformatted)'],
  ['', '', 'empty stays empty']
];

let failed = 0;
for (const [input, expected, name] of cases) {
  const got = formatPhoneNumber(input);
  if (got === expected) { console.log('ok   ' + name); }
  else { console.log('FAIL ' + name + '  in=' + JSON.stringify(input) + ' -> ' + JSON.stringify(got) + ' (expected ' + JSON.stringify(expected) + ')'); failed++; }
}
assert.strictEqual(failed, 0, failed + ' phone-format case(s) failed');
console.log('\nall passed');
