# Scope: Lani V2 Follow-up System (personalized 7-day check-in + promise tasks)

Written for: David (code + GHL build), Harmonie (message wording), Chris (sign-off / disclosures page).
Status: scoped 2026-12-01 (chat 6). Not yet built. The detailed `claude/LANI-V2-FOLLOW-UP-SPEC.md`
referenced in the tracker lives in chat 5's workspace and is not in this repo; this doc is built
from the tracker requirements and Chris's stated ask.

## Goal (Chris, 2026-11-19)
"It's the check-in that we need to put in place, and I want it personalized based on their
conversation." Three tracker items close with this build:
1. **[V2] Follow-up system (promise tasks and 7-day check-in)** - the umbrella.
2. **[V2] Personalized check-in texts** - every check-in is personal to the caller's last call.
3. **[V2] Lani promises team follow-up but nothing creates a task** - create a real task.
Plus the adjacent **[V2] Follow-up text: add disclosures link line** (depends on the disclosures
page going live, Chris's item).

## What exists today
- Post-call SMS already fires: `api/ghl-sync.js` posts to `GHL_WEBHOOK_URL`, and the GHL
  "Voice Agent Lead" workflow sends the immediate follow-up SMS (stack summary + resource links).
- `voice_agent_calls` already stores the conversation: `summary`, `recommended_next`,
  `stack_summary`, `caller_name`, `caller_phone`, `ghl_contact_id`, `profile_type`, `created_at`,
  `vapi_call_id`.
- GHL contact already carries Voice Agent TEXT fields (stage, strategy, blocker, goals, summary,
  recommended next, stack summary).
- One Vercel cron slot is in use (`/api/sync-ghl-objects`, 03:00 daily). Hobby plan runs cron at
  most once per day (see CLAUDE.md), so a second independent scheduler is constrained.

## Architecture options
**A. GHL workflow 7-day wait, templated SMS.** The post-call workflow waits 7 days then sends an
SMS built from the contact's Voice Agent fields. No new code, no cron. Personalization limited to
GHL field templating.

**B. Vercel daily cron + GHL send.** A cron finds calls ~7 days old, composes the message in code
(optionally LLM-written), sends via GHL, marks done in Supabase. Richest personalization, but new
cron (Hobby limit), new send path, a new `checkin_sent_at` column, more to maintain.

**C. Hybrid (RECOMMENDED).** Compose the personalized check-in message **in code at call time**
(`ghl-sync.js`, from `summary` + `recommended_next` + name), write it to a **new GHL TEXT field**,
and let a **GHL workflow wait 7 days then send that field verbatim**. Rich personalization (composed
in code), no new Vercel cron, sending stays in GHL where the other SMS live. Fits the in-progress
investor/vendor workflow split.

## Recommended design (Option C)

### Data / fields
- New GHL contact TEXT field **"Voice Agent Checkin Message"** (TEXT, per the GHL gotcha that voice
  fields must be TEXT). Holds the ready-to-send personalized check-in for the most recent call.
- Reuse existing tags. Add one machine tag **`va-checkin-queued`** so the workflow has a clean entry
  condition, and **`va-team-followup`** for the promise-task branch.
- No Supabase schema change required for Option C. (Option B would need `checkin_sent_at`.)

### Message composition (code, `ghl-sync.js`, additive)
At end of call, when the call is complete and there is a recommendation, build:
> "Aloha {first}, it is Lani at Utah REIA. Last week you were focused on {situation}, and I
> suggested {recommended_next}. How did that go? Reply here and I can point you to the next step."
- `{situation}` from `summary`/stage/strategy; `{recommended_next}` from `recommended_next`.
- No em dashes; no URLs read aloud rules do not apply to SMS but keep it tight.
- **Wording is Harmonie's (chat 5).** The template above is a placeholder for her to refine.
- Write the composed string to the new field in the webhook payload; also set `va-checkin-queued`.

### GHL workflow (David, in Chrome)
- Trigger/branch on `va-checkin-queued` (or within the post-call workflow after the immediate SMS).
- **Wait 7 days.** Guard: only send if no newer call reset the field in the meantime (re-entry
  handling), and if the contact has not replied/opted out.
- **Send SMS** = `{{contact.voice_agent_checkin_message}}`.
- Append the disclosures link line once the disclosures page is live (Chris's item).

### Promise task (code + GHL)
- "Lani promises the team will follow up" needs a real task. Detect the promise signal at call time
  (a structured output or tier/handoff value - confirm which; if none exists, add `va-team-followup`
  whenever Lani set a team-handoff recommendation) and tag the contact.
- GHL workflow branch on `va-team-followup` creates a GHL **task** assigned to the team so a human
  actually follows up.

## Work split
- **David (code, `ghl-sync.js`):** compose the check-in string, add the new field + tags to the
  webhook payload, add the promise-task tag. Additive, behind the GHL field/workflow.
- **David (GHL, Chrome):** create the "Voice Agent Checkin Message" field; build the 7-day wait +
  send step and the promise-task branch (ties into the investor/vendor workflow split already in
  draft).
- **Harmonie (chat 5):** final check-in wording (and the promise-task internal task text).
- **Chris:** disclosures page live, so the link line can be added.

## Open decisions
1. **Architecture:** confirm Option C (hybrid). Default recommendation unless David prefers A or B.
2. **Promise signal:** is there a structured output that marks "team will follow up", or do we tag
   `va-team-followup` on any team-handoff recommendation? Needs a quick check of the V2 outputs.
3. **Check-in timing:** 7 days confirmed by Chris. One check-in only, or a second nudge later?
4. **Scope of who gets a check-in:** all complete calls with a recommendation, or only certain
   tiers/paths? (Exclude TESTING records and no-recommendation calls.)

## Dependencies / sequencing
- Disclosures link line waits on Chris's disclosures page.
- The 7-day wait + send step rides on the investor/vendor workflow split (David, in draft).
- Wording sign-off from Harmonie before the field copy is finalized.
