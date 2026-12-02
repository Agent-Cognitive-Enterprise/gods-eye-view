# Early-warning event engine (fork feature)

Status: **Phases 0–4 implemented (event engine, evidence store, AUTOPILOT
console and camera scheduler, local Qwen assessments, local voice and
narration); Phases 5–6 pending.** Off unless
`GEV_INTEL_ENABLED=1`. This document is the architecture decision record and
operator reference for the Global Early-Warning Autopilot specification
(29 October 2026). It states what exists today; nothing listed as pending is
wired into the UI or advertised in the app.

Guiding principle: the display follows evidence, not noise. The local model
(Phase 3) may interpret; deterministic code owns scoring, lifecycle and (from
Phase 2) the camera; the operator stays in control.

## Architecture

```mermaid
flowchart LR
  subgraph Feeds["server/providers/intel/connectors"]
    U[USGS M4.5+ GeoJSON]
    P5[GDACS · PTWC/NTWC · NWS · EONET<br/>WHO DON · World Bank · ReliefWeb · GDELT]
    G[GhostMaps incident KMZ<br/>via existing watcher]
    R[Replay fixtures<br/>synthetic drills]
  end
  U & P5 & G --> FR[Feed runners<br/>timeouts · ETag · backoff · health]
  FR --> N[normalizeObservation<br/>src/intel/evidence.js]
  R --> RW[Replay world<br/>own memory store + sim clock]
  N --> E[Engine<br/>dedupe · lineage · match · material update]
  E <--> S[(SQLite evidence store<br/>.gev-cache/intel/intel.sqlite)]
  E --> SC[Scoring + lifecycle<br/>deterministic, clock-injected]
  SC --> C[Bounded clustering<br/>complete-link, antimeridian-safe]
  C --> API["/api/intel/* routes"]
  RW --> API
  API --> UI[AUTOPILOT panel · markers · overlay labels/cards<br/>src/ui/intelConsole.js]
  UI --> AP[Scheduler src/intel/scheduler.js<br/>+ framing src/intel/framing.js]
  AP --> NAV[Existing navigation authority<br/>runImmediateNavigation · Cockpit refusal]
  NAV -. handoff / pointer / wheel .-> UI
  E --> AS[Assessor<br/>select · fence · validate]
  AS <--> Q[Local Qwen via KoboldCpp<br/>loopback only, 1 at a time]
  AS --> SC
  V[Local voice provider<br/>src/voice/localSession.js] --> VS[/api/voice-local]
  VS --> STT[whisper.cpp server<br/>127.0.0.1:8791]
  VS --> Q
  VS --> TTS[Piper<br/>local process]
  V --> RUN[Existing action runner<br/>gevActions]
  V --> UI
  UI -- narration --> TTS
```

| Module                                | Owner of                                                                         | Notes                                                                                            |
| ------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `src/intel/taxonomy.js`               | Categories, states, category lifecycle policy, Autopilot defaults, score weights | Ids only; the UI owns display text                                                               |
| `src/intel/evidence.js`               | Observation normalization, sanitization, hashing                                 | Source text is inert, length-capped data                                                         |
| `src/intel/correlate.js`              | Duplicate detection, event matching, lineage, material-change rules              | Every decision returns reasons ("why grouped")                                                   |
| `src/intel/scoring.js`                | Severity, confidence, verification, escalation, attention score                  | Severity and confidence reported separately from attention                                       |
| `src/intel/lifecycle.js`              | Focus window, marker TTL, fade, archive, retraction                              | Driven by last meaningful update, never by polls or reposts                                      |
| `src/intel/clustering.js`             | Bounded-diameter clustering, bounds, centroid                                    | Uses `greatCircleKm`; no planar degrees                                                          |
| `src/intel/engine.js`                 | Folding observations into canonical events                                       | Clock and store injected                                                                         |
| `src/intel/memoryStore.js`            | Reference store contract; replay and test store                                  |                                                                                                  |
| `src/intel/replay.js`                 | Scenario expansion and replay worlds                                             | A drill never writes the live archive                                                            |
| `server/providers/intel/store.js`     | SQLite store (built-in `node:sqlite`)                                            | Retention, corrupt-file recovery, erase                                                          |
| `server/providers/intel/feeds.js`     | Polling, bounded HTTP, conditional requests, backoff, circuit breaker, health    |                                                                                                  |
| `server/providers/intel/connectors/*` | Source mappings                                                                  | USGS, GDACS, PTWC/NTWC, NWS, EONET, WHO, World Bank, ReliefWeb, ACLED (listed), GDELT, GhostMaps |
| `server/providers/intel/geography.js` | Country / US-state bounds and points from bundled Natural Earth                  | Region-only reports                                                                              |
| `server/providers/intel/kmz.js`       | Bounded KMZ/KML reading without a DOM                                            |                                                                                                  |
| `server/providers/intel/service.js`   | Composition, settings, replay, archive                                           |                                                                                                  |
| `server/providers/intel/index.js`     | `/api/intel` routes and feature flag                                             |                                                                                                  |
| `src/intel/scheduler.js`              | Autopilot attention scheduling (pure step function)                              | Deterministic for the same state, input and clock                                                |
| `src/intel/framing.js`                | Camera height and centre for a cluster                                           | Spherical cap fit, viewport FOV/aspect, precision floor                                          |
| `src/intel/client.js`                 | Same-origin `/api/intel` client                                                  | Injected fetch                                                                                   |
| `src/ui/intelConsole.js`              | AUTOPILOT panel, markers, overlay labels/cards, Autopilot controller             | Camera claims via the shared navigation owner                                                    |
| `scripts/qa-autopilot.mjs`            | Browser gate for the console and camera behaviour                                | Real clicks and pointer input                                                                    |
| `src/intel/assessment.js`             | Model prompt, output schema, strict validation, cache key                        | Evidence fenced as untrusted data                                                                |
| `server/providers/intel/localLlm.js`  | Loopback OpenAI-compatible client (KoboldCpp)                                    | No cloud path; busy check; timeout                                                               |
| `server/providers/intel/assessor.js`  | Which events the model assesses, when                                            | Serialized cycles, hourly cap                                                                    |

`src/intel/` is portable (no Node, DOM or Cesium) and is not yet a declared
package export; the server imports it like the existing GhostMaps catalog.
`server/providers/local.js` now builds one GhostMaps watcher and hands it to
both the map layer and intel ingestion, so the repository is still watched once.

## Decisions

1. **Event = fold over observations.** Observations are immutable; the event
   holds the current fold and each material change writes a revision. Replay,
   live ingestion and (later) operator un-merge share one path.
2. **Four separate clocks**: report age, camera eligibility (focus window),
   marker lifetime (TTL with fade over the final 25%), archive retention.
   Only a _meaningful_ update moves the second and third; reposts, duplicate
   copies and feed polls never do. Old incidents arriving now are archived on
   arrival.
3. **Lineage, not headline count.** Copies (declared `derived_from`, the same
   lineage key, or near-identical text from another publisher) join the
   original's lineage. Corroboration counts independent lineages. A lineage
   still has to agree in space and time before it merges two reports, because
   one article can describe several incidents.
4. **Consequences link, they do not merge.** An evacuation order or tsunami
   warning near a primary event becomes a linked child (`consequence_of`).
5. **"Important" is not "true".** Claimed severity and impact are weighted by
   confidence (`evidence_factor`) before they influence attention; critical
   (≥ 95) requires official or corroborated reporting with confidence ≥ 0.7,
   otherwise the score is capped and `critical_blocked` explains why. Events
   below `minimumCameraConfidence` (0.35) are candidates, never camera targets.
6. **No invented coordinates.** Reports without a valid point keep only their
   region code and `geolocation_status: unresolved`; clustering frames them by
   region.
7. **Complete-link clustering.** `groupingRadiusKm` is the maximum distance
   between any two members (a diameter), so chains of neighbours cannot
   stretch a cluster. Bounds take the smallest longitude arc (antimeridian),
   and polar or hemisphere-wide groups are framed as a cap.
8. **SQLite via `node:sqlite`.** No dependency, no server. A corrupt file is
   moved aside and replaced, never fatal.
9. **Retraction authority.** Only an official source or the claim's own
   lineage can retract; anyone else's "false" makes the event `disputed`.
   An official retraction under a feed-native id (a deleted USGS event)
   speaks for that id alone: it acts only on the event carrying the id, is
   ignored when there is none, and on an event other sources also report it
   withdraws its own part. An event so retracted takes no other report.

## Fast Intelligence

Push sources in front of this engine, off unless `GEV_FAST_FEEDS=1`: see
[FAST_FEEDS_IMPLEMENTATION.md](FAST_FEEDS_IMPLEMENTATION.md). Their reports are
ordinary observations of the `social_claim` type and reach the camera only under
the rules above.

## Autopilot (Phase 2)

The AUTOPILOT panel sits at the top of the right rail and stays hidden unless
`/api/intel/status` reports the feature on. It shows: AUTOPILOT ON/OFF and
the pause reason with RESUME; LIVE / DEMO DRILL; the current shot with _why_
(its three largest score contributions) and its scheduling reason; the
priority queue (score, category, verification badge, DRILL badge, rising
escalation, age, confidence, "not a camera target"); camera rules (minimum
score, group size, dwell, critical interruptions on/off, category filters);
feed health; an honest "Local AI: not connected" line; and recent history.
Markers are Cesium points coloured by category, sized by attention and faded
by lifecycle opacity; labels and the evidence card use the world-overlay host
(no Cesium text labels). The card shows verification, confidence, age,
independent sources, the summary, why, attribution and a source link;
synthetic drill events say so on the first line.

Ownership. The pure scheduler decides; the controller executes a shot only
through `runImmediateNavigation('target', ...)`, the same authority voice and
search use, so Cockpit refuses it and follow cameras are released. The
controller subscribes to `subscribeCameraHandoff` and to canvas `pointerdown`
and `wheel` (the Director pattern, with a claiming flag for its own stamp):
any other owner, manual input or a queue selection pauses Autopilot with a
visible reason until RESUME. It never retakes the camera on its own. Settings
changes and the drill are host-only (loopback) like the API.

On a server shared with the local network, every device runs Autopilot in its
own browser (the camera is per viewer) and can follow the live queue. Another
device cannot start a drill or change camera rules (both are shared server
state, host-only); pressing DEMO DRILL there joins a drill the host computer
already started.

Scheduling rules: a shot holds for the minimum dwell; only a qualified
critical cluster (official or corroborated, confidence at least 0.7, score
at or above the critical threshold) can cut it short, once per dwell and no
sooner than 5 s after the previous flight. After the dwell a challenger must
lead by the preemption margin for the confirmation interval, otherwise the
scheduler rotates to the best cluster not yet shown. Cooldown is reserved per
event only when presented; a revision that lands while the event is on screen
counts as seen, while one that lands later lifts the cooldown. Waiting
clusters earn up to 10 fairness points (0.5 per minute). With nothing
eligible the camera moves once to a still global view. Ranks may change
inside the cluster on screen without starting a new shot. Camera timing uses
the wall clock even when a drill replays faster. Nothing runs while the tab
is hidden; on return a single step catches up (no backlog).

Tour: when nothing qualifies as an alert (and after an alert's dwell when
nothing else does), the camera slowly visits other active, cooling or fading
events in turn, 45 s each (`tourDwellMs`), least recently toured first, each
once before any repeats. Tour stops need a location, confidence at least the
camera minimum, a score of at least 40 (`tourMinimumScore`), an enabled
category, and must not be retracted, resolved or disputed. Analyst-compiled
incidents (every source an analyst compilation, i.e. S2 GhostMaps) are tour
stops from confidence 0.25 regardless of score (`tourAnalystIncidents`, on by
default); their cards show them as unverified, and they never become alerts. Tour shots are
labelled "tour · nothing urgent right now", never count as presented alerts
(an event toured past can still raise its own alert), and give way at once to
anything that qualifies. The TOUR rule (`tourWhenIdle`, on by default) turns it
off, restoring the single still global view. The card says why an event is not
an alert: too little evidence, past its focus window, or a filtered category.

Personal relevance (PLACES, `homeLocations`): up to four places (Home,
Family, Travel, Custom), set in the panel from the map centre (AT MAP CENTRE),
stored to about 1 km. Attention rises toward 100 near the nearest
place: `P' = P + (1 − P) · W(d)`, `W(d) = (e^(−d/L) − e^(−R/L)) / (1 − e^(−R/L))`
below the radius `R` (`proximityRadiusKm`, 1,000 km; NEAR) and 0 beyond it,
with decay length `L` (`proximityDecayKm`, 400 km; DECAY). Score 33 becomes
100, 66, 48, 38 and 33 at 0, 250, 500, 750 and 1,000 km. Proximity changes
attention only: confidence and verification stay as the sources make them, so
a nearby rumour is still unverified and still needs the camera confidence to
become an alert. It never lowers a score (a distant major event keeps its
own), and a boosted score stays below the critical threshold unless the event
reached it on its own, so proximity ranks but never interrupts. Distances use
the event's point; a small area (half-diagonal up to 100 km) counts from its
nearest edge, a larger one (a whole state or country) from its centre; region
and country precision count 0.75 and 0.5 of the boost. Queue rows show
"N km from Home".

Camera moves (ZOOM OUT rule, `pullBackEnabled`, on by default): a move to a
distant event first turns the globe at the current height until the event is
centred, waits up to 2.5 s for that view's tiles, then descends. Once the
shot's own tiles have loaded (at most 4 s), the camera holds for
`pullBackHoldMs` (10 s; alerts 1.5×), then every `pullBackStepMs` (5 s) zooms
straight out by an equal ratio, keeping the event centred, until the whole
globe fits with space around it, at least one step before the next move.
While Autopilot runs, the globe keeps up to 300 tiles in memory and preloads
neighbouring tiles; the app's own values return when it stops. Any drag or
wheel input still pauses Autopilot, and the zoom-out never counts as input.
Each browser remembers ON / OFF / PAUSED across reloads (`localStorage`).

Framing: the cluster's spherical radius plus 35 % padding is fitted to the
smaller half field of view at the current aspect ratio, with a floor set by
the least precise member (point 40 km, city 80 km, region 600 km, country
1,500 km). A cluster without a point is framed by its stated bounds or not at
all; hemisphere-wide or polar groups get a global view.

## Local intelligence (Phase 3)

The running KoboldCpp (1.119, `Qwen3.6-35B-A3B-Q4_K_M`, 262k context) was
probed rather than assumed: it listens on `127.0.0.1:8790` on this machine,
supports schema-constrained JSON through `response_format: json_schema`
(plain `json_object` mode produced invalid output and is not used), reports
`queue`/`idle` at `/api/extra/perf`, and has no audio, transcription or TTS
enabled. Its configuration was not changed.

Configuration (server environment): `GEV_LLM_BASE_URL` (default probe
`http://127.0.0.1:5001/v1`; this installation sets `http://127.0.0.1:8790/v1`
in its launcher), `GEV_LLM_TIMEOUT_MS` (default 90 s), `GEV_LLM_DISABLED=1`.
Only loopback hosts are accepted (`localhost`, `127.0.0.0/8`, `::1`), without
credentials, query or fragment; anything else is refused and reported, so
there is no route to a remote or cloud model. The operator can pause it with
the LOCAL AI rule (`localAiEnabled`).

What the model sees: the event's rule category, place, measured feed values
(never a source's own severity suggestion), lineage count, and up to eight
newest observations as `<evidence id="eN" ...>` elements. Evidence text is
plain text with angle brackets neutralized, so it cannot close or forge an
element; the system prompt states that evidence is untrusted and must never be
followed. Drill evidence is sent with its drill labels removed and an explicit
exercise instruction, so the model judges the scenario rather than the label;
live evidence never gets that framing.

What the model may return (schema-constrained, then validated again):
category, severity 0–100, escalation, confidence, material_update, a short
attributed summary, `title_en`/`title_ru`, cited evidence ids and up to four
uncertainties. Any extra field (for example coordinates), an evidence id that
was not supplied, a link or a coordinate pair in prose, an out-of-range value
or malformed JSON rejects the whole reply. A rejected reply is retried once,
then the revision is recorded as rejected and not retried.

How it is used: only for the event revision it assessed; severity can move at
most ±25 from the rule baseline; escalation may replace the rule estimate.
Verification, confidence, corroboration, lifecycle, coordinates and the
camera stay deterministic. A new revision falls back to rules until
reassessed. The card shows the summary and first uncertainty labelled with
the model name, and a translated headline (Russian or English UI) marked as a
machine translation; queue rows show an AI badge.

Scheduling: every 15 s, one cycle at a time (a manual trigger joins the
running cycle); up to three events per cycle, highest attention first,
active and at least 40 or camera-eligible, not yet assessed for this
revision, model and prompt version; a revised event at most every 20 min
(rule-based in between); at most 40 generations an hour. A cycle is skipped
while KoboldCpp reports another client's work (its `idle=0` for six seconds
after our own request is ignored). A timeout or connection failure marks the
model offline until the next probe (60 s) and leaves all scores rule-based;
after a timeout the abandoned generation is stopped (`/api/extra/abort`),
assessments rest for 5 min, and that event revision waits 30 min before a
retry (an earlier version retried it every cycle, keeping the GPU busy).

Measured on this machine: about 13–19 s per assessment; 45 live assessments
across the drill and USGS feed with 0 rejections. Routes: `GET /api/intel/ai`
(status, model, queue, counts, last rejection) and host-only
`POST /api/intel/ai/assess` (run a cycle now).

## Local voice and narration (Phase 4)

KoboldCpp here has no audio, transcription or TTS enabled, so speech runs in
separate local services, installed into the runtime folder only by
`Install-GEV-Voice.ps1` (pinned URLs, SHA-256 verified):

| Part           | What                                                                                                                         | Notes                                                                                                      |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Speech-to-text | whisper.cpp `b5454` CPU build, `whisper-server` on `127.0.0.1:8791`, model `ggml-base-q5_1` (`small` installed as an option) | Started and stopped with the autopilot instance. The GPU is fully used by Qwen, so Whisper runs on the CPU |
| Model          | The same KoboldCpp Qwen, its own client instance                                                                             | A voice session claims the model: the assessor stops before its next job                                   |
| Text-to-speech | Piper 2023.11.14-2, voices `en_US-amy-medium`, `ru_RU-irina-medium`                                                          | One short process per utterance, raw PCM wrapped as WAV, bounded text and output                           |

Licences: whisper.cpp, the Whisper models and Piper are MIT. The voices are
local-use only: `amy` follows the Mycroft mimic3 dataset licence and `irina`
(RHVoice) states its licence as unknown; neither is in this repository.

Routes (`/api/voice-local`, off unless `GEV_LOCAL_VOICE=1`): `GET /status`;
host-only `POST /transcribe` (16 kHz WAV), `POST /turn` (text, language,
screen context) and `POST /session`; `POST /speak` (any viewer, one synthesis at
a time, small queue) for narration. The STT and model addresses must be
loopback; there is no remote fallback. When enabled, the page carries
`<meta name="gev-local-voice">` and only then offers **Local** in the voice
provider list beside OpenAI and Gemini.

Turn protocol (`src/voice/localProtocol.js`): the model answers with
schema-constrained JSON — `language` (en/ru), a short `reply`, and at most three
`calls`. Calls may name nine existing app actions (fly to a place, zoom, whole
globe, layer on/off, track/stop tracking, frame overhead, visual style, move
camera — the full set is too slow to prompt on this machine) or the two
Autopilot tools (`autopilot_control`: on, off, pause, resume, next, explain,
sources; `find_events`: categories, ISO country codes, hours). Every call's
arguments are validated against that action's own schema; one invalid call
rejects the whole reply, which is retried once with the errors and otherwise
refused. App actions run through the existing action runner (so camera moves
take the navigation authority and pause Autopilot like any other owner);
Autopilot tools run in the console. Screen context (camera, current event,
top titles) is passed as fenced data.

Browser adapter (`src/voice/localSession.js`) implements the common session
contract. Capture uses the app's existing AudioWorklet (16 kHz on the audio
thread), with an energy detector for open mic (1.1 s of silence ends an
utterance) and push-to-talk on a 500 ms Space hold. Our own reply pauses
open-mic capture; new speech or a Space hold stops it at once
(`interruption`, `completion: interrupted`). Microphones need a secure context,
so voice input works on the host computer (`localhost`), not from other
devices on the network.

Narration (NARRATION rule, off by default, shown only when Piper is
available): when Autopilot starts a new alert shot (never a tour stop), a short
grounded briefing — drill marker, category and title, verification and
confidence, independent sources, age, nearby events — is spoken in the UI
language (Russian or English) with a caption and a SKIP button, at most once
per event revision. It never plays while a voice session is active, and stops
at once when Autopilot pauses (map drag, other camera owner), on world change
and on teardown.

Measured here, per stage: transcription 1.6–2.6 s, a warm model turn about 4 s
(about 10–20 s when the prompt cache is cold or an assessment is still
running), speech 0.5–1 s. In the headless browser gate, where the globe renders
on the CPU, a full spoken turn took 40–55 s because Whisper, Qwen and the
renderer share six cores; Qwen fills the 8 GB GPU, which leaves no room for
GPU Whisper.

## Evidence contract (summary)

Connectors emit raw records; `normalizeObservation` validates them into:
`observation_id` (provider + item + content digest), `provider`, `publisher`,
`source_type` (`primary_official | eyewitness | secondary_reporting |
aggregator | analyst | synthetic_fixture`), `url` (http/https only),
`license`, `attribution`, `language`, `title`, `summary`, `category`,
`subtype`, `event_key`, `lineage_key`, `derived_from`, `location`
(`lat/lon` or null, `precision`, `geolocation_status`, `region_code`,
`bounds`), `occurred_at`, `published_at`, `received_at`, `valid_until`,
`time_zone_known`, `status_hint`, `metrics`, `entities`, `content_digest`.

Events add `revision`, `lineages`, `verification`, `severity`, `confidence`,
`escalation`, `attention_score`, `score_terms`, `evidence_factor`,
`critical_qualified/blocked`, `lifecycle`, `opacity`, `camera_eligible`,
`focus_until`, `fade_starts_at`, `expires_at`, `links`, and an `explanation`.

## HTTP API (`/api/intel`)

| Route                                                                | Access       | Purpose                                                                |
| -------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------- |
| `GET /status`                                                        | any          | `{enabled:false}` when off; otherwise store, feed and settings summary |
| `GET /events?world=live\|replay&min_score=`                          | any          | Active events (best first) and camera clusters                         |
| `GET /events/:id?world=`                                             | any          | Event, evidence with grouping reasons, revisions                       |
| `GET /archive?category=&provider=&since=&until=&bbox=w,s,e,n&limit=` | any          | History, including archived and retracted                              |
| `GET /feeds`                                                         | any          | Per-feed health, last success/error, newest observation                |
| `GET /settings`, `GET /replay`                                       | any          | Current settings / replay state                                        |
| `PUT /settings`, `DELETE /settings`                                  | this machine | Update (bounded) / reset to defaults                                   |
| `POST /replay {scenario, speed}`, `DELETE /replay`                   | this machine | Start (1–600×) / stop a drill                                          |
| `POST /feeds/:id/poll`                                               | this machine | Poll a feed now                                                        |
| `POST /events/:id/flag {observation_id, note}`                       | this machine | Record a suspected wrong merge                                         |
| `DELETE /history`                                                    | this machine | Erase stored evidence and history                                      |

"This machine" means a loopback socket, no forwarding headers and a matching
`Origin` when one is sent. Reads carry public-source data and follow the
app's own binding (localhost by default).

## Sources (registry)

| Feed                                                                                          | Access                                             | Cadence / latency                                                                                                                                                                                                                | Coverage                                                                                                 | Licence and attribution                                                                           | Failure modes                                                                                                                           | Status              |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| USGS M4.5+ past day (`earthquake.usgs.gov/.../4.5_day.geojson`)                               | Keyless                                            | Polled 60 s with ETag/If-Modified-Since; USGS publishes within minutes, revises later                                                                                                                                            | Global, M4.5+                                                                                            | Public domain (U.S. Government); "U.S. Geological Survey"                                         | Timeouts (seen in testing; retried with backoff), revisions, rare deletions (→ retracted)                                               | Live                |
| S2 GhostMaps dated incident products (`kinetic-30d`, `iran-kinetic`) via the existing watcher | Keyless (optional `GITHUB_TOKEN` as for the layer) | Watched every 15 s by the shared watcher; intel re-reads an edition only when its blob changes. Content is a periodic analyst export: newest entry was 3 days old on 29 Oct 2026, and the "Last 30 Days" product ended June 2025 | Mostly USA and Iran/Middle East                                                                          | CC BY-NC-SA 4.0, "S2 Underground © by S2A1"; non-commercial; processed locally, not redistributed | Dates carry no time zone (`time_zone_known: false`), `NULL` placeholders (dropped), stale exports (archived on arrival)                 | Live, analyst-grade |
| GDACS alerts RSS (`gdacs.org/xml/rss.xml`)                                                    | Keyless                                            | 10 min, ETag; GDACS updates within ~1 h of an event, cyclone episodes every 6 h                                                                                                                                                  | Global; Orange/Red always, Green only EQ/TC/FL/VO; items GDACS marks not current are skipped             | CC BY 4.0 (European Union); "GDACS"                                                               | Automatic model estimates (exposure, not damage); bounding boxes are coarse; long droughts flagged non-current                          | Live                |
| NOAA PTWC (`PHEBAtom.xml`) and NTWC (`PAAQAtom.xml`)                                          | Keyless                                            | 2 min, conditional; bulletins within minutes of a quake                                                                                                                                                                          | Pacific / US & Canada coasts; Information statements skipped                                             | Public domain (U.S. Government)                                                                   | Each centre has its own event id, so they are separate providers that corroborate; only the latest bulletin is in the feed              | Live                |
| NWS active alerts (`api.weather.gov/alerts/active?status=actual&severity=Extreme,Severe`)     | Keyless (User-Agent required)                      | 3 min, ETag                                                                                                                                                                                                                      | United States; VTEC event number ties updates; Cancel resolves                                           | Public domain (U.S. Government)                                                                   | Alerts without a polygon use the union of the named states; marine zones without a polygon stay unlocated                               | Live                |
| NASA EONET v3 open events                                                                     | Keyless                                            | 30 min (no validators)                                                                                                                                                                                                           | Global; storms, wildfires, volcanoes, floods, landslides                                                 | Public domain (NASA)                                                                              | Curated re-publication: lineage is the first upstream source URL; small US wildfires dominate                                           | Live                |
| WHO Disease Outbreak News (`who.int/api/news/diseaseoutbreaknews`)                            | Keyless                                            | 60 min; days to weeks after detection                                                                                                                                                                                            | Global, last 45 days; country-level                                                                      | WHO website terms (attribution, non-commercial)                                                   | Country names parsed from titles; no event key, reports joined by wording/place/time                                                    | Live                |
| World Bank CPI inflation (FP.CPI.TOTL.ZG)                                                     | Keyless                                            | Daily; annual statistic, revised a few times a year                                                                                                                                                                              | Countries (aggregates skipped); latest year within 2 years; >= 50 %, or >= 20 % and 2x the 5-year median | CC BY 4.0 (World Bank)                                                                            | A slow structural signal, not an alert; product thresholds                                                                              | Live                |
| ReliefWeb disasters API v2                                                                    | Approved app name (`GEV_RELIEFWEB_APPNAME`)        | 60 min                                                                                                                                                                                                                           | Global; status alert/current                                                                             | ReliefWeb terms (attribution)                                                                     | Not exercised live: no approved name here (fixture-tested only)                                                                         | Needs a key         |
| ACLED                                                                                         | Account + key; terms restrict redistribution       | —                                                                                                                                                                                                                                | —                                                                                                        | ACLED terms                                                                                       | Listed for visibility; never polled ("needs a key", then "blocked by terms")                                                            | Not ingested        |
| GDELT 2.0 event export (opt-in `GEV_INTEL_GDELT=1`)                                           | Keyless                                            | 15 min                                                                                                                                                                                                                           | Global; CAMEO 14 (protest) and 18–20 (violence), >= 5 articles, city-level, event day within 3 days      | Open, citation required                                                                           | Machine coding is frequently wrong (sports, crime and history read as violence): aggregator grade, never corroborates, 14-day retention | Opt-in              |
| Demo replay (`server/providers/intel/fixtures/demo-scenario.json`)                            | Bundled                                            | Simulated clock 1–600×                                                                                                                                                                                                           | Synthetic                                                                                                | Synthetic test data; every title starts `[DRILL]`                                                 | —                                                                                                                                       | Replay only         |

## Feed connectors (Phase 5)

Each connector maps one source to raw observations; the engine does the rest.
Shared rules:

- Bounded, timed-out fetches (`fetchJson`/`fetchText`/`fetchBytes`) with
  ETag/If-Modified-Since kept per URL; a feed waiting for a key or barred by
  its terms is listed with that status and never contacted.
- Official sources (`primary_official`) keep their feed-native ids as event
  keys, so revisions update one event and cancellations resolve it.
- Places come from the source (point, polygon, bounding box); otherwise from
  bundled Natural Earth country or US-state bounds
  (`server/providers/intel/geography.js`), never invented.
- Machine-coded and copy sources are `aggregator` grade: kept as evidence, but
  never corroboration, never a new-source material update.
- Records older than the 90-day retention are skipped by the feed runner
  (otherwise an old export is archived, pruned and re-ingested on every
  restart).
- Severity hints are calibrated across feeds: GDACS Red 95 / Orange 80; NWS
  Extreme 75 and Severe 50 (+5 observed, +5 immediate, -10 for a watch), so a
  local US weather warning ranks under a humanitarian-scale GDACS alert;
  tsunami warning 95, threat 90, advisory 75, watch 70.
- Every feed except GDELT is on by default when the engine is on, and each can
  be switched off with `GEV_INTEL_<NAME>=0` (`USGS`, `GDACS`, `TSUNAMI`, `NWS`,
  `EONET`, `WHO`, `WORLDBANK`, `RELIEFWEB`, `ACLED`, `GHOSTMAPS`).

## Settings (defaults; product choices, not measurements of danger)

`autopilotEnabled false`, `minimumAttentionScore 70`,
`minimumCameraConfidence 0.35`, `groupingRadiusKm 800` (diameter),
`minimumDwellMs 30000`, `repeatFocusCooldownMs 1800000`,
`criticalInterruptThreshold 95`, `normalPreemptionMargin 15`,
`preemptionConfirmMs 10000`, `maxMarkersInView 200`, `narrationEnabled false`,
`tourWhenIdle true`, `tourDwellMs 45000`, `tourMinimumScore 40`, `localAiEnabled true`,
`tourAnalystIncidents true`, `proximityEnabled true`, `homeLocations []`,
`proximityRadiusKm 1000`, `proximityDecayKm 400`, `pullBackEnabled true`, `pullBackHoldMs 10000`, `pullBackStepMs 5000`,
`categoryRelevance` (0 disables a category for the camera), `weights`.
Stored in `.gev-cache/intel/settings.json`; `DELETE /api/intel/settings`
resets. Category lifecycle defaults are in `src/intel/taxonomy.js`.

## Running

```powershell
$env:GEV_INTEL_ENABLED = '1'
npm run dev -- --host localhost --port 4174 --strictPort
Invoke-RestMethod http://localhost:4174/api/intel/feeds
Invoke-RestMethod -Method Post http://localhost:4174/api/intel/replay `
  -ContentType application/json -Body '{"scenario":"demo","speed":120}'
Invoke-RestMethod 'http://localhost:4174/api/intel/events?world=replay'
# Browser gate (needs the server above):
node scripts/qa-autopilot.mjs --url http://localhost:4174
```

Open the app, find AUTOPILOT at the top of the right rail, press DEMO DRILL
and then AUTOPILOT ON.

## Operations and upstream integration (Phase 6)

- **Offline mode** (`GEV_INTEL_OFFLINE=1`): no feed is contacted; drills and
  the stored archive work as usual. Used by CI and for demonstrations.
- **Separate state**: `GEV_INTEL_DB` moves both the store and the settings
  file, so a second instance or a test run never shares an operator's
  settings.
- **Smoke test**: `scripts/smoke-autopilot.mjs` (Windows: `Test-GEV.ps1`)
  checks the page, the API, a short drill (skipped if one is running), the
  local model and voice; environment problems are warnings unless required.
- **Merge check**: `scripts/upstream-check.mjs` merges upstream in a
  temporary worktree and reports conflicts by area (A20), optionally with the
  gates.
- **CI**: `.github/workflows/fork-autopilot.yml` (gates, audit, Autopilot and
  voice suites, offline browser drill on a production build, Windows
  production smoke). **Sync**: `.github/workflows/upstream-sync.yml` proposes
  upstream merges as pull requests verified by that CI.
- **Deployment**: `Deploy-GEV.ps1` only (CI green, fast-forward, gates, smoke,
  rollback).

Guides: [FORK-MAINTENANCE.md](FORK-MAINTENANCE.md) (branches, sync, CI,
deployment), [AUTOPILOT-OPERATOR.md](AUTOPILOT-OPERATOR.md) (Windows setup and
troubleshooting), [AUTOPILOT-FEEDS.md](AUTOPILOT-FEEDS.md) (supported feeds
and known gaps), [AUTOPILOT-QA.md](AUTOPILOT-QA.md) (acceptance results and
reliability review), [FORK-CHANGELOG.md](FORK-CHANGELOG.md).

## Tests and acceptance mapping

Current results per scenario: [AUTOPILOT-QA.md](AUTOPILOT-QA.md).

Run: `node --test src/intel/*.test.mjs server/providers/intel/*.test.mjs`
(also part of `npm test`), plus `node scripts/qa-autopilot.mjs` against a
running server.

| Spec scenario                                               | Covered by                                                                                              | Result                                                                |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| A01 one verified event                                      | `engine.test.mjs`, `scheduler.test.mjs`, `qa-autopilot`                                                 | pass (flight, 40 km framing, dwell)                                   |
| A02 two events ~300 km                                      | `clustering.test.mjs`, `scheduler.test.mjs` (framing)                                                   | pass                                                                  |
| A03 continents apart                                        | `clustering.test.mjs`, `scheduler.test.mjs`                                                             | pass (separate shots, rotation)                                       |
| A04 179°E / 179°W                                           | clustering and framing tests, `qa-autopilot` (Fiji shot)                                                | pass                                                                  |
| A05 syndicated copies                                       | `engine.test.mjs`, demo replay (Lima)                                                                   | pass                                                                  |
| A06 republished every minute                                | `engine.test.mjs`, demo replay                                                                          | pass                                                                  |
| A07 material development, evacuation                        | `engine.test.mjs`, demo replay                                                                          | pass                                                                  |
| A08 hysteresis / oscillation                                | `scheduler.test.mjs`                                                                                    | pass                                                                  |
| A09 critical arrival                                        | `scheduler.test.mjs`, `qa-autopilot`                                                                    | pass (interrupts once)                                                |
| A10 sensational single source                               | engine, service and scheduler tests                                                                     | pass (capped, cannot interrupt)                                       |
| A11 manual override                                         | `scheduler.test.mjs`, `qa-autopilot` (real mouse drag)                                                  | pass (pauses until RESUME)                                            |
| A12 fade and archive                                        | `engine.test.mjs`                                                                                       | pass                                                                  |
| A13 feed offline / stale                                    | `service.test.mjs`                                                                                      | pass                                                                  |
| A14 KoboldCpp stops during inference                        | `localLlm.test.mjs` (hung generation → timeout)                                                         | pass (offline, rule scores kept)                                      |
| A15 malformed JSON, fake evidence ids, invented coordinates | `assessment.test.mjs`, `localLlm.test.mjs`                                                              | pass (rejected, source data unchanged)                                |
| A16 Russian speech command                                  | `localVoice.test.mjs`, `scripts/qa-local-voice.mjs` (fake microphone playing Piper Russian)             | pass (transcribed, `fly_to_location`, camera at Paris, Russian reply) |
| A17 narration interrupted by the operator                   | `localVoice.test.mjs`, `qa-local-voice` (map drag)                                                      | pass (playback and caption stop at once)                              |
| A18 no remote AI requests                                   | `localLlm.test.mjs`, `localVoice.test.mjs` (server and adapter), `qa-local-voice` (browser network log) | pass                                                                  |
| A19 restart / hidden tab                                    | `scheduler.test.mjs` (no backlog); store reopens on restart                                             | pass (unit); hidden-tab browser QA pending                            |
| A20 upstream change check                                   | —                                                                                                       | pending (Phase 6)                                                     |

Additional: two protests in one city stay separate; retraction authority;
nationwide reports without points; malformed records; batch-order
determinism; corrupt database recovery; retention; KMZ sanitization; prompt-
injection text stored inert (`[DRILL]` rumour).

## Known limitations

- Voice input works only on the host computer (browsers allow microphones on
  `localhost` or HTTPS); other devices can hear narration.
- Explanations and system messages are spoken in the UI language, model
  replies in the speaker's language.
- The model's summary is English only; Russian summaries come with Phase 4
  narration. Its category suggestion is shown in the data but not applied.
- The browser QA gate pauses local AI for its run (camera checks need
  rule-based scores) and restores the setting afterwards.
- Country-level reports are placed at the centre of the country's home
  territory (Natural Earth) and labelled approximate; markers there are not
  incident locations. A bare region code without a resolvable country stays
  queue-only.
- ReliefWeb needs an approved app name, and most of its open disasters have
  aged out of the event list by the time they are read; ACLED is not
  ingested. Multilingual RSS and The Wire are not integrated: no licence and
  terms review has been done for them.
- Event titles are shown in their original language until Phase 3 translation.
- Headless QA renders with SwiftShader; final visual checks should be repeated
  in a GPU-accelerated browser.
- GhostMaps placemarks are analyst compilations with zone-less dates; they
  are scored as analyst sources and never reach "officially reported".
- Operator "flag mistaken merge" records the flag; automatic un-merge is
  pending.
- Translation of non-English titles is pending (Phase 3); text is stored in
  its original language.
- The Windows full suite has two pre-existing, unrelated failures:
  `src/tooling/skyAssets.paintOut.test.mjs` (builds a path with
  `URL.pathname`) and the load-sensitive
  `src/layers/satellites/stale.test.mjs` (passes when run alone).
