# Spanish for Lani — Enablement Steps (runbook)

**For:** David (execute), Chris (go/no-go + voice-accent call)
**Prepared by:** David (chat 6)
**Date:** 2026-12-01
**DoD:** written steps to enable Spanish. Not required live at launch.
**Builds on:** [SPANISH-ACTIVATION-REVIEW.md](SPANISH-ACTIVATION-REVIEW.md) (the decision context).
**Ref:** tracker items "Spanish callers: switch transcriber to multilingual" and
"Spanish for Lani: decision task"; Chris & David Voice Agent meeting, 2026-11-05.

## TL;DR
Chris already upgraded the plan. Turning Spanish on is three Vapi changes on assistant
`39e25be8` (transcriber, prompt, greeting) plus one re-verify. ElevenLabs needs no change.
The one non-obvious risk is routing: **Lani must talk in Spanish but keep every tool
argument and structured-output value in the English routing vocabulary**, or matching
returns zero rows and silently misroutes.

## Confirmed capability (research, 2026-12-01)
- **Deepgram nova-3** supports English/Spanish code-switching with `language: "multi"`,
  and you can bias with `language_hint` (en, es). A Feb 2026 update reduced word-drops in
  mixed-language audio. Sources: Deepgram
  [multilingual code-switching docs](https://developers.deepgram.com/docs/multilingual-code-switching),
  [nova-3 multilingual GA](https://deepgram.com/changelog/nova-3-multilingual-ga).
- **ElevenLabs `eleven_turbo_v2_5`** (Lani's current model) covers Spanish within its 32
  languages, so Harmonie's cloned voice already speaks Spanish. Sources:
  [Turbo v2.5 announcement](https://elevenlabs.io/blog/introducing-turbo-v25),
  [Replicate model readme](https://replicate.com/elevenlabs/turbo-v2.5/readme).

## Current config (assistant 39e25be8, verified 2026-12-01)
- Transcriber: Deepgram `nova-3`, `language: "en"`, `confidenceThreshold: 0.4`, English keyterms.
- Voice: ElevenLabs `eleven_turbo_v2_5`, Harmonie clone `Xi53u0N6awPQcGCxrwD3`, fallback
  `eleven_multilingual_v2`, pronunciation dictionary `ADAuPBSTdbkdLuvxkAi1` (the "REIA" rule).
- Brain: `claude-sonnet-4-6`. Tool: `find_resources`. Greeting: English.

## Steps

### Step 1 — Transcriber: switch to multilingual (the main change)
On assistant `39e25be8`, set the transcriber to:
- `language: "multi"` (was `"en"`). This keeps English callers working (auto-detect) while
  adding Spanish, which is right for a mixed Latino + English audience. Use `"es"` only if
  Spanish callers are routed to a separate Spanish-only assistant.
- Keep `provider: deepgram`, `model: nova-3`, `numerals: true`, `confidenceThreshold: 0.4`.
- If Vapi exposes `language_hint` / `keyterm` per language, add `en` and `es` hints.
- Add Spanish real-estate keyterms alongside the English ones (e.g. "préstamo de dinero
  fuerte", "financiamiento privado", "flip", "renta", "mayorista", "notas"). Keyterm biasing
  is English-oriented today, so treat Spanish keyterms as best-effort and lean on test calls.

Send the full transcriber object in one update (a nested PATCH replaces the whole object), the
same way the keyterm and idle-timeout changes were made.

### Step 2 — Prompt: speak Spanish, keep routing values English (critical)
Add one block to the system prompt (prompt is chat 5's domain, so hand the wording to chat 5;
the REQUIREMENT is chat 6's):
- "Detect the caller's language from their speech and respond in that language (English or
  Spanish). Match the caller: if they speak Spanish, speak Spanish."
- **"Regardless of the spoken language, every value you put in a tool call (`find_resources`
  service, topic, stage, strategy, blocker, state, county) and every structured output you
  emit must be in English, using the exact routing terms you were given. Translate the
  caller's Spanish into the English routing term before you call the tool."**

Why this matters: routing matches on English tokens (the four stage/strategy vocabularies in
CLAUDE.md). A Spanish tool argument like "préstamo de dinero fuerte" will not match
`money_lender_private__hard_money`; the query returns zero rows and Lani falls through to a
weaker answer that still sounds fine. This is the single most important Spanish step and the
one the earlier review did not cover.

### Step 3 — Greeting (optional, low effort)
The web widget opens with an English line (`public/index-new.html`,
`overrides.firstMessage`) and the Vapi `firstMessage` is English, so a Spanish caller hears
English until they speak. Options: (a) leave it (Lani switches once they talk), or (b) a
bilingual opener, e.g. "Aloha, I am Lani, the Utah REIA AI assistant. / Hola, soy Lani, la
asistente de IA de Utah REIA. How can I help you? / Como puedo ayudarle?" Keep single-quoted
JS, no apostrophes.

### Step 4 — ElevenLabs voice (no change needed; optional upgrade)
No change required: turbo_v2_5 + Harmonie's clone speak Spanish. Caveat: it is an English
clone, so expect a light English accent. Optional fast-follow for accent quality: a
Spanish-native voice or clone (Chris's call). The pronunciation dictionary only fixes "REIA"
and is safe to leave on.

### Step 5 — Re-verify structured outputs after publishing
Any transcriber/prompt publish on Vapi has historically risked dropping the structured
outputs. After the change, make a test call and confirm the "Structured data extracted" log
line still shows all 7 outputs. (artifactPlan currently carries all 7 structuredOutputIds.)

### Step 6 — Downstream content (English today, optional fast-follow)
Follow-up SMS, resource names, and GHL fields are English. Lani will *speak* Spanish without
this, but a fully Spanish experience needs Spanish SMS copy (Harmonie) and localized resource
text later. Not required to turn Spanish on.

## Test plan (one Spanish call before trusting it)
1. Call and speak only Spanish. Confirm the transcript captures Spanish (Step 1 working).
2. Confirm Lani replies in Spanish in Harmonie's voice (Steps 2, 4).
3. In the Vercel intake/sync logs, confirm the `find_resources` arguments and structured
   outputs are **English routing terms**, not Spanish (Step 2 working) and that a real match
   came back (not a fallthrough).
4. Confirm all 7 structured outputs present (Step 5).
5. Make one English call to confirm `"multi"` did not regress English.

## Rollback
Set the transcriber `language` back to `"en"` and republish. Prompt/greeting changes are
versioned, so revert to the prior prompt version. No data migration involved.

## Effort / sequencing
- Minimum to turn on: Steps 1, 2, 5 (about half a day plus one test call). Step 3 optional.
- Fast-follow polish: Spanish voice, bilingual greeting, Spanish SMS/resources.
- Not needed for launch (Chris moved Spanish off the launch blockers, 2026-11-19).

## Decisions for Chris
1. `"multi"` (mixed EN/ES, recommended) or a separate Spanish-only assistant.
2. Native-accent Spanish voice now, or keep Harmonie's clone and treat accent as fast-follow.
