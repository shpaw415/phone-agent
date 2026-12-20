# Changelog

## 1.2.0

- Missions settle as soon as their call reaches a terminal state, even when the
  provider status callback is lost (stale tunnel, rejected signature, restart
  mid-call): reconciled missions report delivery honestly ("Delivery unknown")
  and their call records gain an end time so finished calls show in history.
  Marketplace report c3198113.
- A failed AI-session mint can no longer resurrect a settled call as a phantom
  "ringing" entry: closed bridges never persist stale records.
- Dashboard APIs fail closed without a real page token, and the call-detail
  endpoint validates identifiers before any file access.
- Telephony webhooks verify signatures against the URL-path provider's own
  credentials, so per-mission provider overrides settle correctly; the
  active-provider gate still applies to inbound calls.
- Tunnel `status` and `rewire` outputs redact the endpoint secret from wiring
  URLs.
- Telephony hooks are POST-only, enforce provider signatures unconditionally,
  and only accept the active provider's inbound routes; media starts use
  single-use, call-bound tokens with replay and duplicate-socket refusal.
- The six CLI tools ship as reviewable payload files (same install names), the
  dashboard ships a bilingual guided tour with a replay button, and the UI now
  follows the dashboard language live.

## 1.1.0

- Missions settle at terminal status with honest delivery reports (issue #4),
  and reconciliation recovers matching historical calls.
- TwiML `<Parameter>` nested inside `<Stream>` (fixes Twilio 13000/12200),
  TERMINAL import fix in the bridge, opener waits for `session.created`.
- alwaysOn page server (no idle stop — kills Twilio webhook/media timeouts)
  and session prewarm during ringing for faster pickup.
- Incoming calls: direction fix for queryless sockets, voicemail box
  (`take_message` + recording), lead-the-call greeting and silence nudges,
  whisper queue; inbound hang-up guardrail; whispers never leak to the caller.
- Webhook signatures verified by default; sandbox mock signs requests.

## 0.1.0

- Promote the security-reviewed beta authentication fixes to the first stable
  release so normal marketplace installs receive the corrected version.

## beta-5

- Require valid provider signatures on every telephony webhook, including
  upgrades from installations that saved verification as disabled.
- Correct signature URL reconstruction through prefixed public hook paths.
- Authenticate media starts with single-use, call-bound tokens carried in
  properly nested Stream Parameters; support queryless provider connections
  without starting an unauthenticated model session.
- Bind media events and disconnects to their owning socket, prevent replay and
  duplicate-call takeover, and time out unauthenticated sockets.
- Require the dashboard page token on sensitive APIs; validate call identifiers
  before filesystem access. Update setup guidance and verification diagnostics.
- Add an isolated authentication regression harness using synthetic credentials
  and a local model stub. No real phone calls or desktop tasks are performed.
