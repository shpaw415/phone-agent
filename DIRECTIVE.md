# Directive — phone-agent correction round (marketplace report c3198113)

## Context

The publisher accepted the Plugin Guard solution for marketplace bug report
`c3198113-b00c-41b8-a8ca-cb04ee728a66` ("Outbound mission remains ringing after
the call is completed"). This interactive thread implements the approved
reviewer proposal on the existing checkout (`/home/agent/plugins-create/
phone-agent`, v1.1.0 + uncommitted webhook-hardening suite, left untouched as
the separate release blocker for that suite).

## In scope

1. **Ringing-mission reconciliation (the report fix).** In
   `server/core.ts` `reconcileMissions()`, gate the eligible-call filter on
   terminal status alone (drop the `endedAt` requirement): a stream-close
   `completed` outbound record is proof the call is over even when the provider
   status callback was lost. `settleMission` already defaults a missing
   `endedAt` and already emits the "Delivery unknown" report the reporter
   expects. When a settled record lacks `endedAt`, backfill it from the
   mission's end time and persist via `saveDetail`/`upsertSummary` so the
   history entry shows an end time (the history list filters on `endedAt`).
   Regression case added to `mission-finalization.test.ts` (orphaned
   completed-call mission settles with delivery-unknown report; call record
   gains an end time).
2. **`/api/calls` traversal fix (council blocker `gp-path-traversal`).** The
   `?full=` value is validated with the same CallSid rule used by the
   telephony webhooks (`^[A-Za-z0-9_-]{4,64}$`) before it reaches
   `loadDetail`/a file path.
3. **Shipped-payload readability (council blockers `inline-payload-unreadable`
   and `gp-src-coverage`).** The six `tools[]` bodies moved from inline
   manifest strings to real `files[]` payloads under `tools/` (byte-identical
   content, verified programmatically; install paths `ob-plugin-<id>-<name>`
   unchanged). `server/index.html` markup split to short lines with
   content-identical transformation.
4. **Guided tour (council blocker `missing-guided-tour`).** Bilingual en/fr
   `tour.json` in `files[]` (exec false), `dashboard.tours[]` entry with
   `trigger: "first-open"`, `data-ob-tour` attributes on real controls, a
   feature-checked replay button, path-based section preselect for
   `/missions` and `/settings` frame URLs, `tourBtn` i18n key in all four
   languages, and a `tour.test.ts` contract test.
5. **Round-2 council blockers.** `sec-api-auth-fail-open`: `apiAuthed()` fails
   closed (empty and `dev-preview` tokens open nothing) with a regression
   asserting 401 without a token in `scripts/auth.test.ts`;
   `gp-provider-gate-blocks-override`: the active-provider webhook gate now
   applies to inbound routes only (`/voice`, `/voicemail`) while `/outbound`
   and `/status` are accepted for the per-mission provider override whenever
   the signature verifies against that provider's own credentials;
   `gp-status-tunnel-secret-leak`: `tools/status.ts` strips query strings
   from tunnel wiring URLs like the tunnel CLI does.
6. **Round-3 council blockers.** `gp-provider-gate-blocks-override`
   (signature side): `hookSigned` now resolves the signing key from the
   URL-path provider's own credentials (`telConf` forced to that provider)
   so signed cross-provider `/outbound` and `/status` webhooks verify;
   regression in `scripts/auth.test.ts` signs cross-provider hooks with
   distinct per-provider keys (inbound gate still enforced).
   `gp-ts-undeclared-fields` / `tsc-bridge-hangupat`: the dead
   `b.hangupAt` write in `server/bridge.ts` is removed, the real
   `ended`/`endedBy` flags written by the hangup tool are declared on
   `CallRec` (making the queryless-start trust check live as authored), and
   the `app.ts` fallback dictionary is typed `Record<string, string>`.
   `i18n-lang-hint-ignored`: `/api/i18n` resolves the host hint
   (`x-open-bot-language` header, then plugin json setting); the app prefers
   `?lang=`, then that hint, then the browser locale, sets
   `documentElement.lang`, and re-applies strings on a bounded i18n refresh
   interval (10 s) so a live dashboard language switch works without reload.
   The `/api/calls` traversal guard also gains its regression case, and the
   stray indentation on the page-prefix route line is fixed.
7. **Round-4 council blocker.** `gp-rewire-secret-leak`: the tunnel tool's
   `rewire` output now strips query strings from wiring URLs via a
   `printableState()` helper (same redaction as `status`), so the endpoint
   `?secret=` credential never lands in agent transcripts.
8. **Phantom-resurrection fix (found by the regression harness during the
   test ladder).** `openXai`/`connectXai` async mint-failure paths called
   `saveBridge(b, true)` unconditionally: when a prewarmed session's mint
   failed after the provider status callback had already closed and settled
   the call, the stale in-memory record overwrote the terminal one,
   resurrecting finished calls as phantom `ringing` entries (the same
   stuck-state class as report c3198113). Added `saveBridgeIfLive()` —
   persistence only while the bridge is still the live map entry (the same
   liveness guard the websocket close handler already uses) — applied to the
   four session-failure save sites. The auth/finalization/tour suites run
   green on this revision.
9. **Tour file metadata (caught by `ob-plugin test` on the exact revision).**
   `tour.json` gains the parseTour top-level contract fields (`id:
   phone-tour`, bilingual `title`, `version: 1`); `tour.test.ts` asserts
   them so the installer parser contract stays covered.

## Out of scope (deferred recommendations, unchanged)

All reviewer recommendations from round 1: delegate authority documentation,
constant-time compares, `innerHTML` escaping in `renderLive`, `res.ok`
checks, i18n fallback completeness, polling while hidden, README/CHANGELOG
refresh, `auth-debug.test.ts` dedup, `bridge.ts` type cleanups, language
hint handling, webhook body caps, WebSocket frame caps, French operator
whispers, `as never` casts. The uncommitted webhook-hardening suite (its own
CHANGELOG/manifest state) is a separate pending release, not part of this
round's scope.

## Acceptance criteria

- `bun test` green (mission-finalization, auth, auth-debug, tour suites).
- `tsc --noEmit` clean; `ob-plugin test` / `validate` / `doctor` clean.
- Review council unanimous approval on the post-fix revision.
- No publish without explicit user confirmation.
