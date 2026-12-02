# Scope: Monthly Partner Referral Report (item 869)

Written for: David (code, done), Chris/ops (GHL email workflow), Harmonie (email copy/branding).
Status: code built and tested, PR open. INERT until ops wires the webhook.

## Goal (Chris, 2026-12-01)
On the 1st of each month, email each referral partner a report of ONLY their own
referrals: how many this period, the dates, the kind of help asked for, and a
running all-time total. Caller detail is limited to what the partner already got
in the referral notice (first name + need). Partners who cannot be paid per
referral still get the report; it just carries no billing line.

## What the code does (shipped in this PR)
- `api/lib/partner-report.js` aggregates the prior calendar month from
  `vendor_referrals`, grouped per partner, and composes a plain-text report body
  (no em dashes, no URLs). It POSTs one payload per partner to
  `GHL_PARTNER_REPORT_WEBHOOK_URL`.
- `api/partner-referral-report.js` is a manual/testable wrapper (dry-run, a
  specific `?period=YYYY-MM`, `?force=true` to resend).
- The monthly run is triggered from `sync-ghl-objects.js` on the 1st (UTC),
  right after the nightly vendor refresh, so **no new cron is added** (Hobby
  2-cron cap). The partner emails are fresh at that point.
- Idempotent per `(partner, month)` via the new `partner_report_sends` table, so
  a re-run never double-emails.

### Payload the GHL workflow receives (per partner)
```
{
  partner_company_name, partner_email, vendor_ghl_record_id,
  period, period_label,        // "2026-11", "November 2026"
  referral_count,              // this month
  running_total,               // all time
  billable_count,
  report_body,                 // pre-rendered text, drop into the email body
  generated_at
}
```

## Decisions / defaults (flagged for Chris, easy to change)
1. **Zero-activity partners are skipped** — a partner with no referrals that
   month gets no email (no "you had 0 referrals" message). Change: have the job
   also send to enrolled partners with a zero count.
2. **Email only** (per Chris: "email to the contact on their GHL vendor record").
   A partner with no `company_email` on their vendor record is skipped until one
   is added. SMS fallback is possible later if wanted.
3. **Caller detail = first name + need only**, matching the referral notice.

## Ops side still needed (not code)
- **Create the GHL workflow "Voice Agent - Partner Monthly Report":** trigger =
  inbound webhook; action = Send Email to `{{inboundWebhookRequest.partner_email}}`
  with subject like "Your Utah REIA referrals, {{inboundWebhookRequest.period_label}}"
  and body = `{{inboundWebhookRequest.report_body}}` wrapped in Utah REIA
  branding. Give David the webhook URL.
- **Set `GHL_PARTNER_REPORT_WEBHOOK_URL`** in Vercel (team UTAH REIA). Until set,
  the job composes and logs but sends nothing.
- **Harmonie:** email wrapper copy/branding (header, footer, tone). The
  per-referral lines are data-generated; the surrounding wrapper is hers.
- **Add emails for the 3 partners missing one** on their GHL vendor record, or
  they stay excluded: **Family Tree Capital Investments, JMOSS, PropStream**.
  With email today: CamaPlan, CostSegregation.com, Mariah Insurance Agency Inc,
  REIPrintMail, RHINO Property Management (5 of 8).

## Testing / rollout
- Verified with a stubbed fetch (dry + real paths, composition, skip-no-email,
  idempotency). `vendor_referrals` is currently empty (no real referrals yet;
  real lenders not yet enrolled, CLAUDE.md open item 8), so a live run reports
  zero until real referrals land.
- First live run: once the workflow + webhook URL exist, preview with
  `GET /api/partner-referral-report?period=<month>&dry=true`, then send.
