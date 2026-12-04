# Follow-up cadence map (by problem type)

Written for: **Chris** (sign-off on the timing + the flagged decisions), **David** (builds to this map), **chat 5 / Harmonie** (draft guardrails and wording).
Status: **proposal for Chris to confirm**, per tracker item 898 ("research and map the cadence before it is built"). Synthesizes Chris's approved decisions (tracker 907, 2026-12-03) and the per-call timing Chris approved on 2026-11-03. **Supersedes the Option C (flat GHL 7-day) architecture** in `LANI-V2-FOLLOW-UP-SPEC.md`; 900 is held until this map is signed off.

## What Chris already approved (tracker 907)
- Messages are **sent through GHL but written by a third-party app using Claude** — the app reads the caller's context and timing, drafts a personalized SMS/email, and sends it through GHL (lands in the contact thread).
- **5 tracks:** urgent, working with a partner, project underway, learning, deciding.
- **Code picks the track** plus a **time-sensitive flag**.
- **Text by default**, with an **Angela call as the urgent track's touch 3**.
- **Urgent wins** when a caller matches two problems.
- **Stop rules:** reply, booked, handled, STOP, a new call comes in, and a cap of **2 automatic texts**.

## The map (proposed timing — Chris to confirm the numbers)

Timing seeds come from the 2026-11-03 spec (2 / 7 / 14 / 30 days). "Touch 1 delay" is days after the call; later touches are days after the previous touch.

| Track | Selected when (from the call record) | Touch 1 | Touch 2 | Touch 3 | Channel / owner |
| --- | --- | --- | --- | --- | --- |
| **Urgent** (time-sensitive) | time_sensitive flag set (see keyword list) | **2 days** | +3 days | **Angela call** (+2 days) | SMS x2 then human call |
| **Working with a partner** | a vendor/partner was delivered (`vendor_matches` present) or a vendor booking | **7 days** | +7 days (optional) | — | SMS |
| **Project underway** | active/experienced stage + a deal in progress (strategy fix_and_flip / brrrr / rehab, or goal says "finishing / underway / in progress") | **14 days** | +14 days (optional) | — | SMS |
| **Learning / getting ready** | exploring or getting_started stage, or an educator/course was delivered, or goal = learning | **14 days** | +16 days (optional) | — | SMS |
| **Deciding** (still deciding) | strategy "not sure yet" / no strong signal (default fallback) | **30 days** | — | — | SMS |

Max **2 automatic texts** per track (907); the urgent track's touch 3 is a **human Angela call**, not an automatic text, so it is allowed on top.

### Time-sensitive flag (drives the Urgent track; urgent wins ties)
Set it when the call record (`goals`, `summary`, `specific_need`, `blocker`) contains a deadline-type situation. Proposed keyword list (Chris to extend):
`eviction, foreclosure, pre-foreclosure, notice of default, auction, behind on payments, must sell, distressed, probate deadline, loan due / maturing / balloon / coming due, tax lien, tax liability, back taxes, closing this week, under contract`.

### Tie-break (when a caller fits more than one track)
`urgent` > `working with a partner` > `project underway` > `learning` > `deciding` (deciding is the default). Urgent always wins (907).

### Stop rules (checked before every send)
Do not send, and end the sequence, if any is true: the contact **replied**, an **appointment was booked**, the item was **handled**, they texted **STOP** / are DND / opted out, a **new Lani call** came in since (that call starts a fresh sequence), or the **2-automatic-text cap** is reached. Exclude **TESTING** records and calls with no recommendation.

## How it runs (build shape, for David)
Chat 5's proposed design (907), adapted to this repo's constraints:

1. A **daily scan** finds contacts whose **next touch is due** (from the last call's track + touches already sent).
2. For each, gather the **Lani call record** (`voice_agent_calls`) **plus GHL activity since the call** (replies, bookings, new calls) to apply the stop rules.
3. **Claude drafts** the message with Lani guardrails: no loan/legal/tax advice, no claims the data does not show, no em dashes, tight. (Needs an Anthropic API key in the Vercel app — new env var.)
4. Check **DND + quiet hours**, then **send via the GHL conversations API** so it lands in the contact thread (not a new GHL-templated SMS).
5. Record the send (new `voice_agent_followups` table or a `last_followup_at` / `followup_touch` on the call) so the cap and cadence are enforced and re-runs are idempotent.

**Cron constraint (important):** the Hobby plan caps us at **2 cron jobs**, and both are used (`sync-ghl-objects` 03:00, `backfill-call-identity` 04:00). So the daily follow-up scan must **fold into an existing daily cron** (same pattern as the monthly partner report folding into `sync-ghl-objects`), not a 3rd cron — unless the project moves to Vercel Pro.

## What is already built, and what changes
- **PR #13 (live, inert):** `ghl-sync.js` composes a flat 7-day `checkinMessage` at call time and tags `va-checkin-queued`, for a GHL 7-day wait/send branch that was never built.
- **Keep** (per 900): the call-time composed message is a useful **seed/fallback** if Claude drafting is unavailable.
- **Change:** the flat **GHL 7-day send branch stays HELD** (do not build it). The new **daily job replaces it**, drafting at send time (fresher context than a message frozen at call time) with the per-track cadence above.
- The **promise-task** part (a GHL team task when Lani says the team will follow up, via `va-team-followup`) is **unchanged** and can proceed independently.

## Reference: track selection (David builds to this once timing is signed off)
```
selectFollowupTrack(call):
  if timeSensitive(call.goals, call.summary, call.specific_need, call.blocker): return 'urgent'   // wins ties
  if nonEmpty(call.vendor_matches):                                            return 'partner'
  if stage in (active, experienced) and projectInProgress(call):              return 'project'
  if stage in (exploring, getting_started) or call.educator_match or learningGoal(call): return 'learning'
  return 'deciding'   // default
```

## Open decisions (Chris)
1. **Confirm the per-track timing** in the table (especially **project-underway**, which is a new 907 track with no 2026-11-03 number; 14 days proposed).
2. **Review-before-send?** Does a human approve Claude's draft before it sends, or does it send automatically within the guardrails? (907 left this open.)
3. **Channel:** SMS only, or email for the non-urgent long-delay tracks (deciding at 30 days)? (907 said text by default.)
4. **Sender identity:** the Lani/Utah REIA number, or Angela for the human touch? Who owns replies?
5. **Time-sensitive keyword list** above — extend/approve.
6. **Anthropic API key** for the Vercel app (new env var) so the job can draft with Claude.

## Dependencies / sequencing
- Needs decisions 1-6 before the daily job is built.
- Rides on the investor/vendor workflow split (795) only for the promise-task branch, not for the daily job.
- Disclosures link line still waits on Chris's disclosures page.
