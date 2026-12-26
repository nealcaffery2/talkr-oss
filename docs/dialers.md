# Talkr Platform — Sales Dialers (Phase 5)

**Status:** living document. Design established 2026-08-25; matches
`packages/core/src/dialer.ts`, `packages/db/src/schema.ts` (Dialers section),
`apps/server/src/services/campaigns.ts`, `apps/server/src/services/dial-sessions.ts`,
`apps/server/src/routes/campaigns.ts`, `apps/server/src/routes/twiml-dialer.ts`,
and `apps/server/src/worker/dialer-handlers.ts`.

Phase 5 is the sales-engagement heart of the platform: campaigns of leads,
rep dial sessions that move through them, and three shipping dial modes
(power, progressive, parallel) plus a **designed-but-disabled** predictive
mode. Everything rides the existing event-sourced call pipeline — a session
call **is** a normal call, with campaign/session linkage stamped in
`calls.raw` (the `queueId` precedent), so the state machine, recordings,
reconciliation, reporting and Podio sync all work unchanged.

**Compliance is existential for dialers.** Every compliance rule below is
stated as an invariant with the test that pins it (§7). A suppressed number
is never dialed. Auto-dialing never happens outside a lead's calling window.
Attempt caps hold per day and in total. Parallel dialing tracks abandonment
against a hard ≤3% cap and drops to one line when breached. There is no
caller-ID rotation for filtering evasion, no DNC bypass, and no carrier-limit
gaming anywhere in this design — and none is planned.

---

## 1. Data model

Migration `packages/db/migrations/0008_dialers.sql` (journal tag
`0008_dialers`). Three tables, plus two
expression indexes on `calls.raw` linkage.

**campaigns** — `id, org_id, name, status ('draft'|'active'|'paused'|'archived'),
mode ('power'|'progressive'|'parallel'|'predictive'), settings jsonb,
created_by, created_at, updated_at`. Unique `(org_id, name)`.

`settings` (typed as `CampaignSettings` in core, defaults resolved by
`resolveCampaignSettings`, every value clamped there):

| Key | Default | Meaning |
|---|---|---|
| `callerIdPhoneNumberId` | — | phone_numbers row used as caller ID (falls back to the click-to-call v1 rule: rep default, else any active org number) |
| `callingWindowStart` / `callingWindowEnd` | `09:00` / `20:00` | allowed local dial window, "HH:MM"; deliberately inside the 8am–9pm TCPA telemarketing window |
| `timezonePolicy` | `lead` | `lead` = lead's timezone when known (`leads.raw.timezone`), else org timezone; `org` = always org timezone |
| `maxAttemptsPerDay` | 2 | per-lead dial attempts per org-local day (clamped 1–6) |
| `maxAttemptsTotal` | 8 | per-lead lifetime attempts in this campaign (clamped 1–30) |
| `retryBackoffHours` | 4 | base for retry scheduling (§4), clamped 1–72 |
| `parallelLines` | 2 | parallel-mode simultaneous dials, clamped 1–10 (**hard cap 10**; the abandonment cap below is what really throttles a rep) |
| `amdVoicemailUrl` | — | https URL of the rep's recording; played instead of `amdVoicemailText` on a machine, and to a person who answers while the rep is already bridged (the abandon path) |
| `abandonmentCapPercent` | 3 | abandonment cap, clamped to **≤3** — cannot be configured above the FTC guidance line |
| `amdEnabled` | false | TeXML answering machine detection on REST dials (parallel mode) |
| `amdAction` | `hangup` | `hangup` or `voicemail_drop` on machine detection |
| `amdVoicemailText` | — | org-configured `<Say>` text for `voicemail_drop` |

**campaign_leads** — `id, org_id, campaign_id (fk, cascade), lead_id (fk),
status ('pending'|'in_progress'|'contacted'|'completed'|'suppressed'|'removed'),
attempts, last_attempt_at, next_attempt_at, priority, last_outcome, created_at`.
Unique `(campaign_id, lead_id)`; selection index
`(campaign_id, status, next_attempt_at, priority)`; `(lead_id)` index.

Status semantics: `pending` = dialable (respecting `next_attempt_at`);
`in_progress` = a dial is in flight; `contacted` = a human conversation was
reached (terminal for auto-dialing — follow-ups are the rep's/Phase 7's job);
`completed` = exhausted (`max_attempts`) or closed by a non-conversation
terminal disposition (e.g. wrong number); `suppressed` = the number hit the
suppression list (never dialed again by any campaign); `removed` = detached
by a manager (re-attaching flips it back to `pending`).

**dial_sessions** — `id, org_id, campaign_id, user_id, mode (snapshot of the
campaign mode at start), state ('active'|'paused'|'ended'), started_at,
ended_at, dialed_count, connected_count, abandoned_count,
current_line_limit (null until the abandonment cap trips, then 1),
meta jsonb, created_at`. **Partial unique index `dial_sessions_one_active_uq
ON (user_id) WHERE state = 'active'`** — one active session per rep, enforced
by the database, not by application hope.

Counters are **recomputed from the calls table** (never incremented) so the
cursor-tailing watcher (§5) can rescan freely without double counting:
`dialed` = calls stamped with this session; `connected` = those with
`answered_at` set that were neither abandoned nor machine-answered;
`abandoned` = those journaled abandoned.

**Session linkage on calls** rides `calls.raw` (no calls-table columns):
`raw.campaignId`, `raw.dialSessionId`, `raw.campaignLeadId`,
`raw.dialBatchId` (parallel batch uuid), `raw.dialMode`, plus outcome stamps
`raw.abandoned`, `raw.parallelWinner`, `raw.amdResult`. Two partial
expression indexes (`calls_dial_session_idx`, `calls_campaign_raw_idx`) keep
the in-flight/session/rate queries indexed.

## 2. Campaign lifecycle & RBAC

`draft → active ⇄ paused → archived`. Only `active` campaigns can host
sessions; a campaign pausing mid-session makes the next advance refuse with
`campaign_not_active` (the in-flight call finishes normally — we never yank
a live conversation).

New permissions (additive, end-of-list in `packages/core/src/rbac.ts`):

- `campaigns.manage` — create/edit/activate campaigns, attach/detach leads.
  Manager and admin.
- `campaigns.run` — list campaigns, view stats, run dial sessions. Rep and up.

API surface (`apps/server/src/routes/campaigns.ts`):

- `GET /v1/campaigns` (run) — list with per-status lead counts.
- `POST /v1/campaigns` (manage) — create; predictive mode is accepted as a
  draft but can never activate while the predictive flag is off (§6).
- `PATCH /v1/campaigns/:id` (manage) — name/mode/settings/status.
- `POST /v1/campaigns/:id/leads` (manage) — attach by explicit
  `lead_ids: []` and/or by simple `filter: {status?, source?, assigned_user_id?}`.
  `ON CONFLICT (campaign_id, lead_id)` re-attach revives `removed` rows to
  `pending`; every other existing status is left untouched.
- `DELETE /v1/campaigns/:id/leads` (manage) — detach (`status='removed'`).
- `GET /v1/campaigns/:id/stats` (run) — lead status counts, attempt totals,
  calls/answered/abandoned, current rolling abandonment rate.

## 3. Session lifecycle & the `next` path

- `POST /v1/dial-sessions {campaign_id}` (run) — validates the campaign is
  `active` **and the rep's presence is available + fresh** (same 90s math as
  routing). The partial unique index turns a second concurrent start into a
  clean 409 `session_exists`.
- `POST /v1/dial-sessions/:id/pause` / `resume` / `end` — pause blocks
  `next` and auto-advance; end stamps `ended_at`, recomputes final counters,
  and releases any `in_progress` campaign_leads whose dial already reached a
  terminal state back to `pending`.
- `GET /v1/dial-sessions/active` — the caller's active/paused session, for
  page reloads.
- `POST /v1/dial-sessions/:id/next` — **the heart.** One transaction-ish
  sequence per line (1 line for power/progressive, N for parallel):

```
1. load session (org+user scoped) — must be active, must belong to caller
2. refuse when a session call is still in flight (non-terminal)      → 409
3. load campaign — must still be active                              → 422
4. candidate query: top-25 pending campaign_leads by
   (priority DESC, next_attempt_at ASC NULLS FIRST, created_at ASC)
   with next_attempt_at ≤ now, attempts < maxAttemptsTotal
5. SELECTION-TIME COMPLIANCE (SQL + core pickNextCampaignLead):
   a. suppression: candidates whose number is suppressed (org scope
      voice|all, or campaign scope for this campaign) are marked
      status='suppressed' immediately and skipped — never dialed
   b. per-day attempt cap: today's dials counted from the calls table
      (org-local day), candidates at the cap skipped
   c. calling window: evaluated per candidate in its timezone
      (timezonePolicy §1); outside-window candidates skipped
6. nothing eligible → 200 { idle, reason } — the session goes idle with an
   explicit reason (outside_calling_window | waiting_retries | exhausted),
   never an error, never a sneaky after-hours dial
7. mark the pick in_progress (attempts+1, last_attempt_at)
8. DIAL-TIME RE-CHECK: suppression is re-queried immediately before the call
   is created, and createOutboundCall (the existing click-to-call service)
   runs its own suppression gate again. A hit marks the campaign_lead
   'suppressed' and LOOPS to the next candidate — the session moves on.
9. the call is created through the EXISTING createOutboundCall with
   additive campaign context (raw stamps + campaign caller ID); power/
   progressive: the rep's browser then connects exactly like click-to-call;
   parallel: the server REST-dials the seller (§5)
10. respond with the call + lead card (contact, phone, property, lead
    status/source) — what the rep sees before the seller answers
```

Session progress rides the existing pg NOTIFY → SSE bus as
`session.updated` events (org + user scoped); the web session panel refetches
on them.

## 4. Per-mode semantics

**Power** — the rep drives. `next` dials one lead; a filed outcome
never auto-dials; the rep presses Next again. The baseline mode; everything
else builds on it.

**Progressive** — the platform drives, one call at a time. When a session
call's disposition is saved, the service enqueues a `campaign-advance`
job (dedupe key `campaign-advance:{callId}` — exactly once per call, no
matter how many times the disposition is re-saved). The handler applies the
disposition outcome to the campaign_lead (all modes) and, for progressive
active sessions only, places the next call server-side through the same
`next` internals, then publishes SSE; the web shows a cancelable countdown
and connects the browser leg. The advance validates session+campaign are
still active and no call is in flight (a retry of the job after the call was
created is a no-op).

**Parallel** — N simultaneous PSTN dials for one rep (N = `parallelLines`,
hard cap 10, further capped to 1 while `current_line_limit` is set). `next`
picks N distinct leads and REST-dials each (`provider.createCall`, new on the
provider interface) with `?call=<id>&leg=pstn` status callbacks and an
`answerUrl` of `/twiml/campaign-answer`. First answer wins:

- `/twiml/campaign-answer` (synchronous call-control, fast-ack discipline):
  locks the session row, checks whether the batch already has a winner.
  - **No winner + human (or AMD off):** this call claims the bridge
    (`raw.parallelWinner`), responds `<Dial answerOnBridge
    record-from-answer-dual><Client>rep</Client></Dial>`, and enqueues a
    `cancel-sibling-dials` job that calls the new
    `provider.cancelCall(providerCallId)` on every still-live sibling.
    Siblings then end `canceled` through the normal webhook pipeline —
    `canceled` is already a terminal state in `call-state.ts`; nothing new
    touches the state machine.
  - **Winner already claimed:** the seller answered and no rep can bridge —
    this is an **abandoned call**. Journaled on the call
    (`call.abandoned` event + `raw.abandoned`), counted in the session and
    the rolling abandonment rate, the campaign_lead is retry-scheduled with
    outcome `abandoned`, and the caller hears the org's abandonment message
    (identification, per FTC abandoned-call rules) before hangup.
- After every abandon the abandonment cap is evaluated (§7 invariant C4);
  a breach sets `current_line_limit = 1` and writes an audit journal entry
  (`dial_session.lines_reduced`) — the session dials one line from then on.
- Losing legs' campaign_leads are retry-scheduled by the watcher (§5) when
  their `call.canceled` terminal event lands.

**The parked rep leg ("hot line").** Bridging at the answer still rings the
rep's browser first: about 3s of ringback for a seller who has just said
hello (measured 2026-11-24: 1.0s in the handler, 2.9s for the browser to pick
up). Mojo and the like keep the rep on an open line instead. So a browser
that can do it calls `POST /v1/dial-sessions/:id/agent-leg {batch_id}` right
after `next`, once its softphone is listening for the invite (rung from
`next` itself, the invite could beat the softphone's arming, and an idle
softphone drops a ring from one of our own numbers as a stray). When
`organizations.settings.dialerHotLine` is `true` (or lists the rep's user id)
and the batch is still ringing with no winner, Talkr REST-dials the rep's
browser from the batch's first caller ID with inline
`<Pause length="90"/><Hangup/>` and answers `agent_leg: true`; otherwise
`false` and nothing changes. The leg's state lives on the session row
(`meta.agentLeg`: `ringing`, `up`, `bridged`, `gone`), written under the
session lock and fed by `/webhooks/telnyx/agent-leg`.

At `/twiml/campaign-answer` the winner claim reads that leg under the same
session lock:

- **leg up:** the seller's TeXML is the call's room (`talkr-<callId>`,
  `roomJoinTexml`, recorded from the customer side) and the rep's leg is
  redirected into it (`/twiml/join-room?as=agent`). Live-checked: a leg held on
  `<Pause>` joins the room on a call update.
- **leg still ringing:** the seller waits in the room on its hold music and
  the claim leaves `pendingCallId`; the leg's `in-progress` callback moves it
  in. If the leg ends without answering, the seller hears the recording and
  the call is journaled abandoned (`rep_unreachable`).
- **no leg** (older browser, setting off, the ring failed): `<Dial><Sip>`.

The call is then an ordinary room: `raw.promotedRoom` and both
`call_participants` rows are written at the claim, so transfer, monitoring and
hold work as on a hand-dialed call. One leg per batch; the browser hangs it up
when the batch rings out.

**A held win.** First answer wins, but a phone that is off goes to voicemail
two seconds in, and that voicemail used to win the batch and cancel the people
still ringing (2026-11-24). So when the claim finds a parked leg whose browser
sent `hold: true` with `/agent-leg`, and the line's detector names a machine
early (`raw.amdEarly`: premium, or a `hangup` campaign), the win is stamped
`raw.winHeld` with `winAt` and the sibling cancel is not queued. The rep is in
the room with whoever answered at once, as before. Then:

- **machine** (`/twiml/campaign-amd`, or the rep's Drop VM): `releaseHeldWin`
  clears the win under the session lock, the seller leg goes to the recording,
  and the rep's leg is redirected back to `/twiml/agent-park` (`agentLeg` back
  to `up`). The `amd` session event carries `parked: true`. The next line to
  answer claims the batch and the same leg is moved into its room; the leg's
  `call_legs` and `call_participants` rows move with it.
- **anything else from the detector:** `confirmHeldWin` drops `winHeld` and
  queues `cancel-sibling-dials`.
- **no word in 6 s** (`HELD_WIN_MAX_MS`): the same, the next time the browser
  reads `GET /v1/dial-sessions/:id`, which it does every couple of seconds
  while a batch is out. That response also carries `agent_leg`, the parked
  leg's state, so a browser that missed the stream event knows its line is
  waiting again.
- **nothing else ringing** when the machine is named: the win stays on the
  books and the leg ends, as without a hold.

A second line that answers while a win is still held is a second answer like
any other: it hears the recording and counts toward the abandonment cap. A
browser that does not send `hold` gets the old rule, cancelled at the answer.

Parallel advance is explicit (`next`), like power — the rep finishes the
call and asks for the next batch.

**Predictive** — **designed, not shipped, disabled by config.** See §6.

### Retry scheduling & disposition outcomes (core, pure)

`computeRetrySchedule(attempts, settings, now)`:
`next_attempt_at = now + min(retryBackoffHours · 2^(attempts−1), 72h)`;
at `attempts ≥ maxAttemptsTotal` the lead goes `completed`
(`last_outcome='max_attempts'`) instead. Applied on: no-answer / busy /
failed / canceled terminal events without a conversation, abandoned calls,
and AMD machine outcomes.

`campaignOutcomeForDisposition(...)` (applied by the `campaign-advance`
handler on every dispositioned session call):

| Disposition | campaign_lead |
|---|---|
| `adds_suppression` (DNC) | `suppressed` (the suppression record itself is written by the existing disposition path) |
| `treat_as_conversation` (follow up, appointment, offer made, …) | `contacted` |
| `wrong_number` | `completed` (bad number — retrying is pointless) |
| anything else (no answer, voicemail, other) | `pending` + retry schedule, or `completed` at the attempt cap |

The watcher (§5) applies an interim outcome from the terminal call event
(answered-by-human → `contacted`, else retry-schedule) so a rep who skips
wrap-up never leaves a lead stuck `in_progress`; the disposition, when it
arrives, refines it.

## 5. Reacting to events without touching apply-events

`apply-events.ts` is frozen. The dialer reacts through the Phase 10
cursor-tailing pattern: a self-perpetuating **`dialer-watch`** job (interval
`DIALER_WATCH_INTERVAL_MS`, default 1000ms, seeded by worker-main) tails
`call_events` (source key `dialer_call_events` in the existing
`webhook_fanout_cursors` table, with the same overlap window) for
`call.answered` + terminal events on calls carrying `raw.dialSessionId`:

- terminal event → campaign_lead outcome (guarded: only rows still
  `in_progress`), session counter recompute, `session.updated` SSE;
- everything is idempotent by construction (recomputed counters, guarded
  status transitions, dedupe-keyed jobs), so the overlap rescan is free.

REST-dialed parallel calls are cancelable server-side; browser-dialed
power/progressive calls are hung up by the rep (existing softphone), so
`cancelCall` is only ever invoked on our own REST dials.

## 6. Predictive mode — designed, disabled

The pacing interface ships in `packages/core/src/dialer.ts`:

```ts
interface PacingInput  { availableReps, expectedAnswerRate, expectedWrapupSeconds,
                         abandonRate, abandonCapPercent }
interface PacingDecision { linesToDial }
type PacingStrategy = (input: PacingInput) => PacingDecision
```

The documented algorithm (`conservativePacer`) is classic answer-rate
pacing: `lines = floor(availableReps / expectedAnswerRate)` clamped by a
safety factor that shrinks toward 1.0 as the measured rolling abandonment
rate approaches the cap, so the pacer converges on progressive (1 line per
rep) whenever it is at risk of abandoning calls.

**It is OFF and stays OFF**: activating a predictive campaign (and starting
a session on one) requires `DIALER_PREDICTIVE_ENABLED=true`, which defaults
to false and is not set anywhere. This is deliberate: **tuning predictive
pacing responsibly requires real-world answer/abandon statistics that do not
exist yet.** The expectedAnswerRate/expectedWrapup inputs must come from
observed campaign history, and the abandonment guardrail must be validated
against live carrier behavior before a single predictively-paced call is
placed. Until that data exists, predictive is a documented interface and an
enum value, not a behavior. No test exercises a predictive dial because no
predictive dial can happen.

## 7. Compliance invariants (each pinned by a test)

Suppression scope for AUTO-dialing = **any unexpired suppression record on
the number** (org scope any channel, plus campaign scope for the dialing
campaign). This is deliberately stricter than manual click-to-call, which
gates on `voice|all`: a seller who just texted STOP is never auto-dialed —
machine-initiated outreach to someone who opted out of texts is exactly the
complaint generator compliance-first forbids — while a rep's own judgment
call (manual dial) remains possible since voice consent was not revoked.

| # | Invariant | Pinned by |
|---|---|---|
| C1 | A suppressed number is never selected: selection marks suppressed candidates `suppressed` and skips them. | `dialer-compliance.test.ts` "suppressed lead is never selected" + core `dialer.test.ts` selection suppression cases |
| C2 | Suppression is re-checked at dial time; a hit (e.g. DNC landing mid-session) marks the lead `suppressed`, is never dialed, and the session moves on to the next lead. | `dialer-compliance.test.ts` "mid-session suppression" + "dial-time re-check race" (test-seam injection between selection and dial) |
| C3 | No auto-dial outside the lead's calling window (lead timezone when known, else org). Outside the window `next`/advance go idle with an explicit reason. Invalid timezone data **fails closed** (no dial) — auto-dialing is machine-initiated, so a config bug must block dialing, not enable it. | `dialer-compliance.test.ts` "calling window blocks selection" + core window unit tests |
| C4 | Rolling abandonment rate (campaign scope, trailing 30 days, denominator = human-answered dials) is hard-capped at ≤3%: `abandonmentCapPercent` cannot be configured above 3, breach immediately drops the session to 1 line, journaled. The pure decision function supports recovery when the windowed rate falls back under the cap; the in-session reduction is sticky for the session's remainder (conservative). | `dialer-parallel.test.ts` "cap trip drops to 1 line" + core abandonment math tests (incl. recovery) |
| C5 | Per-lead attempt caps: per-day (org-local day) and total, enforced at selection; exhausted leads go `completed`, never redialed. | `dialer-compliance.test.ts` "attempt caps across days" + core cap tests |
| C6 | An answered call with no rep to bridge is journaled `abandoned`, counted in the session and the rolling rate, and the caller hears an identification message — never silent dead air then hangup without trace. | `dialer-parallel.test.ts` "abandonment counted" |
| C7 | Parallel line count is hard-capped at 3 regardless of configuration. | core `resolveCampaignSettings` clamp test |
| C8 | Predictive dialing cannot be activated: flag off ⇒ activation and session start refuse with `predictive_disabled`. | `dialer-session.test.ts` predictive refusal |
| C9 | One active session per rep (partial unique index — DB-enforced). | `dialer-session.test.ts` |
| C10 | Caller ID is always a number the org owns and has active: the campaign's pinned number when set, else the rep's own voice lines, local area code first, then the least-used over 7 days (§9). No spoofing, no DNC bypass, no carrier-limit evasion. | core `dialer.test.ts` pickRotatedCallerId cases |

## 9. Caller ID on a session line

`createOutboundCall` with a `campaignContext` and no `callerIdPhoneNumberId`
asks `chooseCallerId` to rotate (`services/caller-id.ts`): the pool is the
rep's own active voice lines; a line in the destination's area code wins,
else the line with the fewest outbound calls in the trailing 7 days
(`core pickRotatedCallerId`). A rep with no line of their own falls through
to the click-to-call default. This is what CallTools calls a "least recent"
strategy with local presence and JustCall a number pool: every line is one
the org bought and registered, and the point is that one number does not
carry a whole list. A campaign pin still wins when a manager sets one.

## 8. AMD (answering machine detection)

Available on REST dials only (carrier constraint), i.e. parallel mode.
`amdEnabled` sets `MachineDetection` on `calls.create` (`Enable` for the
`hangup` action, `DetectMessageEnd` for `voicemail_drop`, so the verdict lands
at the beep) with `AsyncAmd` and `AsyncAmdStatusCallback`
`/twiml/campaign-amd?call=`. **Detection runs behind the call.** Held in
front of it, Telnyx does not request the answer URL until it has decided, and
the person who picked up hears nothing for that long: seconds for a clear
`human` and up to half a minute for an `unknown`, so they hang up before the
rep is on. So `/twiml/campaign-answer` bridges (or abandons) whoever
answers, at once, and the verdict arrives later.

On a verdict sure enough to take a line off a rep who is already talking on
it (`machine_end_beep`, `fax`; and `machine_start` on a `hangup` campaign,
where it is the only machine verdict) at `/twiml/campaign-amd`:

- journal `call.amd` (answeredBy + action), stamp `raw.amdResult`,
  retry-schedule the campaign_lead (`machine_hangup` or `voicemail_dropped`),
  recompute counters, publish `session.updated` event `amd`;
- `hangup`: hang the seller leg up;
- `voicemail_drop`: redirect the seller leg to `/twiml/campaign-vm-drop`
  (`<Play>` the rep's recording or `<Say>{amdVoicemailText}`, `<Hangup/>`);
- hang up the rep's client leg, so the rep is free for the next batch while
  the recording plays.

`amdDetection: 'premium'` sends `DetectionMode: Premium`. The regular
detector judges by timing and rarely names a machine: in testing,
voicemails came back `unknown` after a 30s beep wait. The same test line gave `unknown` at 38s on
regular and `machine_end_silence` + `machine_end_beep` at 32s on premium (two
callbacks; only the beep acts). Premium is $0.0065 a call against $0.002.
`organizations.settings.dialerAmdDetection: 'premium'` does the same for
every session in the org, whatever its campaign says.

On premium the dial asks for `Enable`, not `DetectMessageEnd`, and
`machine_start` acts (the callback URL carries `p=1`): the rep is taken off
the line a few seconds into the greeting, before the voicemail's own tone is
in their ear. The seller leg then goes to `/twiml/campaign-vm-drop?wait=1`,
which answers `<Record playBeep="false" timeout="2" maxLength="20">` with the
plain drop URL as its action: `<Record>` is the verb with a silence timer, so
the recording starts once the greeting has been quiet for 2s. `playBeep`
defaults to true and would put a tone of ours on the seller's voicemail. The
rep's own press (`/v1/calls/:id/vm-drop`) waits the same way, since they
press mid-greeting. Not yet seen on a real voicemail: how early premium says
`machine_start`, and how `<Record>`'s silence timer behaves on one.

`POST /v1/calls/:id/vm-drop` is the rep calling it: same journal and lead
outcome with `answeredBy: machine_rep`, the seller leg goes to the recording
(`audio_url` for one other than the session's) and the rep is free at once.
409 `not_a_session_line` for a call Talkr did not dial for a session; the
browser plays the recording itself there.

A leg that lost the batch (`raw.abandoned`) is already hearing the recording
and is left alone. A `human` or `unknown` verdict changes nothing, and neither
does `machine_end_silence` / `machine_end_other`: those come from timing rules
(3.5s of silence, a long first sentence) that a seller who lets the rep talk
first also fits, so the rep, who can hear which it is, keeps the line. The rep
hears a machine's greeting until the verdict; that is the price of nobody
hearing dead air. A request that still carries `AnsweredBy` (detection held
in front) is handled at `/twiml/campaign-answer` as before.

`human` (or AMD off) proceeds to the normal bridge/abandon decision.
Machine-answered calls are **excluded from the abandonment-rate denominator**
(FTC safe-harbor measures abandonment against calls answered by a person)
and from `connected_count`.

**Plainly stated:** all AMD behavior here is exercised through fixture
payloads with genuine signed webhooks against the real ingestion code, but
**live AMD accuracy is untested on real traffic**.
Telnyx's detection timing (and its `MachineDetection` parameter spelling —
telnyx-setup.md, *Still unverified*), `DetectMessageEnd` beep behavior, and false
human/machine rates must be validated on real traffic before AMD decisions
are trusted operationally.

## 9. Web

`/campaigns` (nav link added immediately after Floor): campaign list with
mode, status, lead-status progress bars and stats; create/edit (mode +
settings) for managers; a dial-session panel for reps — Start/Pause/End,
campaign name + mode, dialed/connected/abandoned counters, the current lead
card (contact, phone, property, lead status/source), explicit **Next** in
power/parallel, auto-advance countdown (cancelable — cancel pauses the
session) in progressive, all live via the existing SSE stream. A session
call is a normal call: the existing global CallBar drives it and the outcome
files itself (`services/auto-disposition.ts`); the softphone gains one additive
`connectExisting(call)` to open the media leg for a server-created call.

## 10. Documented assumptions

1. **Calling-window default 09:00–20:00 local**, deliberately inside the
   TCPA 8am–9pm window; configurable but the *evaluation* is per-lead local
   time. Lead timezone comes from `leads.raw.timezone` (IANA name, mapped
   from the CRM) — when absent, the org timezone is used
   (`timezonePolicy: 'lead'` default). Area-code timezone inference is a
   documented later step, not silently guessed at.
2. Calling-window evaluation **fails closed** on invalid timezone data
   (contrast: SMS quiet hours fail open because a human rep is replying to
   an active conversation; auto-dialing has no human judgment in the loop).
3. "Per day" for attempt caps = the **org-local calendar day** (same
   `AT TIME ZONE` bucketing as reporting).
4. Attempts are counted **when the dial is created** (not when it connects)
   — over-counting is compliance-safe; a canceled-before-dial progressive
   call still consumes its attempt.
5. Session counters and abandonment rates are **recomputed from calls**, not
   incremented, so at-least-once processing and cursor rescans cannot drift
   them.
6. Abandonment rate window = trailing 30 days, campaign scope (FTC measures
   per campaign over 30 days); denominator = human-answered campaign calls,
   machine-answered excluded. A breach is evaluated on every abandon; the
   in-session line reduction is sticky until the session ends.
7. `contacted` is terminal for auto-dialing; follow-up work belongs to the
   rep / the Phase 7 workflow engine (not this phase's concern).
8. Parallel bridge quality: the winner's bridge (`<Dial><Client>`) means the
   seller hears ringing until the rep's browser answers. Real-world bridge
   latency and the resulting perceived-abandonment risk are untested until
   live traffic exists; the conservative default of 2 lines reflects that.
9. The `campaign-advance` enqueue in the disposition path and the additive
   `CreateCallInput` extension are the only edits to
   `apps/server/src/services/calls.ts`; `apply-events.ts`, `call-state.ts`
   and `routing.ts` are untouched.
10. Predictive stays off (§6) until real answer/abandon statistics exist.
