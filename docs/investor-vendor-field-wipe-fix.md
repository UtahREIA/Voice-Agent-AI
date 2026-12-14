# Fix: workflow wipes investor/vendor custom fields when the other profile type calls in

**Asana task:** `1216956146526003` — "Fix workflow logic wiping investor/vendor custom fields when the other profile type calls in" (owner: David; directed to Chris for sign-off)

**File:** `api/ghl-sync.js`
**Status:** investigation complete + draft fix. **Not yet applied.** Per the house rule, any change to the Lani voice agent needs a `planned` row in `voice_agent_tracker_log` first, and the GHL-workflow half needs Chris's approval.

---

## The bug

A genuine dual member (enrolled as a **vendor** on an earlier call) who later calls in as **investor-only** gets their vendor custom fields erased.

In `api/ghl-sync.js`, lines **1560–1603**, a "clear stale vendor fields" step fires a second `PUT` to the GHL contact that writes empty strings to the seven Voice Agent Vendor fields:

| Field | GHL custom-field id |
|---|---|
| Voice Agent Vendor Service Type | `ESvM4hhpSnQWiuluGard` |
| Voice Agent Vendor Investor Types | `1nvU9eGll7NYZ73YIR7e` |
| Voice Agent Vendor Market | `vdrZr28gqAsDntrN6CPG` |
| Voice Agent Vendor REIA Connection | `kzolZI3cyPGf4THu00T0` |
| Voice Agent Vendor Enrollment Interest | `tvoRTYDCkAbIjslA7PGC` |
| Voice Agent Vendor Follow Up Preference | `ttt3eBFkIUjIqV6JBrpF` |
| Voice Agent Vendor Summary | `IzhYTD89SrsXDUZFGxLK` |

The clear is skipped only when `isBothCaller` is true.

## Root cause

`isBothCaller` (lines 466–478) is true only when vendor answers arrive **on the current call** (vendor structured outputs present, or `profileType` says "both"). It has **no check for a prior vendor enrollment**. So an investor-only call from a prior vendor has `isBothCaller = false` → the clear runs → real vendor data is wiped.

The asymmetry confirms it: the **vendor** fork already does "cross-door detection" (lines 526–544) — it queries `voice_agent_calls` for prior *investor* calls and upgrades the profile to `Both`. The **investor** path's clear has no equivalent check for prior *vendor* calls.

## The fix — two parts

### Part 1 — code (`ghl-sync.js`)

Before the clear, mirror the vendor fork's cross-door query. If this phone has any prior `vendor`/`both` call, the fields are legitimate — preserve them:

```js
// Preserve vendor data for a known dual member: a prior vendor/both call means
// these fields are legitimate, not stale — don't blank them.
let hadVendorBefore = false;
if (process.env.SUPABASE_URL && effectivePhone) {
  try {
    const digits = String(effectivePhone).replace(/\D/g, '').slice(-10);
    const q = digits.length === 10 ? '+1' + digits : effectivePhone;
    const r = await fetch(
      `${process.env.SUPABASE_URL}/rest/v1/voice_agent_calls?caller_phone=eq.${encodeURIComponent(q)}&select=profile_type&order=created_at.desc&limit=10`,
      { headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + SUPABASE_KEY } }
    );
    const rows = await r.json();
    if (Array.isArray(rows)) {
      hadVendorBefore = rows.some(x => {
        const t = (x.profile_type || '').toLowerCase();
        return t.includes('vendor') || t === 'both';
      });
    }
  } catch (e) { console.error('prior-vendor preserve check:', e.message); }
}

if (isBothCaller || hadVendorBefore) {
  console.log('Both/prior-vendor caller — keeping vendor fields, skipping stale-vendor clear');
} else {
  // ...existing clear PUT (lines 1577–1603)...
}
```

> Confirm the exact `SUPABASE_KEY` variable name in scope at this point (the vendor fork uses `SUPABASE_KEY_V`; line 1180 re-declares `SUPABASE_URL`). Reference `process.env` directly if no key var is in scope.

### Part 2 — GHL workflow (Chris's decision)

The clear exists specifically so a leftover Vendor Service Type doesn't trip the workflow's **"Vendor Service Type is not empty"** branch and wrongly re-route an investor into vendor vetting (see the code comment at line 1564). If Part 1 preserves the fields, that branch would re-fire on every dual member's investor call.

**Recommended:** change the vendor-vetting branch to key off the **`Vendor Pending Review` / `va-vendor-enroll` tag** (added only on a real vendor/both enroll call) instead of field-presence. Then preserved data never re-triggers vetting, and the stale-vendor clear can eventually be removed entirely.

## Caveats

- **Phone-format match.** The query uses exact `caller_phone` eq (mirroring the vendor fork's `+1`+10-digit form). If `voice_agent_calls` stores other formats, prior calls may be missed. CLAUDE.md's rule is "match on last 10 digits," so a `caller_phone=like.*<last10>` filter may be more robust — verify against live rows before finalizing.
- **Casing drift.** `profile_type` appears as `investor` / `Investor` / `both` / `Both`; the `.toLowerCase()` guard above handles it (see the `lani-profile-type-both` note).

## Definition of done (from the task)

- [ ] `planned` row logged in `voice_agent_tracker_log` (Asana gid `1216956146526003`, `lani_scope` = vendor-field clear).
- [ ] Part 1 applied in `ghl-sync.js`; Chris approves the Lani change.
- [ ] Part 2 workflow branch changed to tag-based (Chris).
- [ ] Retested with a sample contact: call as investor after a prior vendor enrollment → vendor fields survive, and vendor vetting does **not** re-trigger.
