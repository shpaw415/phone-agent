# Configuring phone-agent with the user

You are configuring the `phone-agent` open-bot plugin on this desktop for the user.
Walk them through it step by step. Never print or echo secret values; fill
them with the write-only commands shown here.

## What this plugin needs

The plugin makes and answers **real phone calls** with a speech-to-speech agent
(xAI Grok Voice bridged over a telephony provider: Twilio by default, or
SignalWire with `phone_provider=signalwire`). Before it can place or take a call
it needs: an **xAI API key** (usually already covered by the shared key on the
Config page), a **telephony account** on the active provider (credentials + one
purchased phone number), and a **public endpoint URL** so the provider can reach
this desktop. Until all pieces are set, `ob-plugin-phone-agent-status` reports
what is missing.

## Settings

Change with `ob-plugin settings phone-agent KEY=value` (or the Plugins page).

| key | type | default | what to ask the user |
| --- | ---- | ------- | -------------------- |
| public_base | string | (empty) | Managed by the plugin in `auto` mode (built-in endpoint, cloudflared fallback). Any other URL you set here is used as-is (manual endpoint, supervisor stands down). |
| public_mode | enum | auto | `auto` = the dashboard's built-in public endpoint when reachable, cloudflared quick tunnel as fallback (self-healing, auto re-wiring). `tunnel` = quick tunnel only. `off` = manage by hand. |
| endpoint_origin | string | (empty) | Public origin of this open-bot (e.g. `https://open-bot.example.com`) — builds the `/hooks/...` endpoint URL when `ob-plugin endpoint` only reports an internal one. |
| phone_provider | enum | twilio | Which telephony provider places the calls: `twilio` or `signalwire`. |
| instructions | string | (built-in prompt) | **Default call prompt** — standing rules for incoming calls and for missions placed without explicit `--instructions`. Voice and model are NOT settings: they are per mission (`--voice` / `--model` on the call CLI, or the advanced fields of the dashboard form). |
| capabilities | string | (built-in list) | What the open-bot desktop may be asked to do from a call (told to the phone agent; per-mission override with `--capabilities`). |
| delegate_agent | string | (empty) | Only if they want delegation to run with a specific opencode agent. |
| delegate_timeout | number | 240 | Seconds a delegated desktop task may take during a call. |
| auto_answer | bool | true | Whether incoming calls to the provider number are answered by the agent. On = the agent greets first, leads the conversation, and can take a voicemail. Off = the line becomes a voicemail box: up to 2 minutes of recording, saved in the plugin data folder and announced by notification. |
| twilio_verify | bool | true | Verify Twilio webhook signatures — on by default, `public_base` must match the URL wired in the Twilio console. |
| twilio_base | string | https://api.twilio.com | Leave empty except for tests against a mock. |
| twilio_account_sid | secret | (empty) | Twilio console → Account Info. |
| twilio_auth_token | secret | (empty) | Twilio console → Auth Token. |
| twilio_phone | string | (empty) | The Twilio number to call from and listen on, E.164 (`+1…`). |
| signalwire_space | string | (empty) | The Space name (the `xxx` of `xxx.signalwire.com`). |
| signalwire_project | secret | (empty) | SignalWire Dashboard → API Credentials → Project ID. |
| signalwire_token | secret | (empty) | SignalWire API token (needs the **Voice** scope). |
| signalwire_phone | string | (empty) | The SignalWire number to call from and listen on, E.164 (`+1…`). |
| signalwire_signing_key | secret | (empty) | SignalWire Dashboard → API Credentials → Signing Key — required now that verification is on by default (without it, incoming SignalWire calls are refused). |
| signalwire_verify | bool | true | Verify SignalWire webhook signatures — on by default. |
| signalwire_base | string | (empty) | Blank = `https://SPACE.signalwire.com/api/laml`. Override for tests only. |
| xai_api_key | secret | (empty) | Only if the shared xAI key is not on the Config page. |

## Public endpoint (auto)

With `public_mode=auto` (default) and no manual `public_base`, the supervisor
(`ob-plugin-phone-agent-tunnel`, spawned by the page server) keeps a public
URL alive, in this order:

1. **Built-in dashboard endpoint** (preferred): `https://<public-origin>/hooks/<userId>/phone-agent`
   — stable URL, wakes the idle page server on every hit, no extra tool. The
   supervisor verifies it answers with this plugin's id, then writes
   `public_base` and re-wires the **Twilio number** through the REST API
   (VoiceUrl/StatusCallback) using runtime credentials — never printed or
   logged. When the endpoint is secured, the secret rides the webhook URLs as
   `?secret=` (providers cannot send headers); set `endpoint_origin` once if
   `ob-plugin endpoint` only reports an internal URL.
2. **cloudflared quick tunnel** (fallback): adopted automatically when the
   endpoint is not reachable from the public internet (cloudflared is
   installed by the plugin setup). Its URL changes on every restart; the
   supervisor refreshes `public_base` and re-wires Twilio each time, and
   revives an idle-stopped page server itself (a direct tunnel cannot wake
   it).

Commands: `ob-plugin-phone-agent-tunnel status` (mode, URL, wiring — secret
redacted), `rewire` (force a pass now), `stop`. A manual `public_base`
(neither `/hooks/` nor trycloudflare) wins: the supervisor stands down and
you wire the provider console yourself. SignalWire wiring always stays manual
(its console). A named tunnel would need the user's Cloudflare login — never
set one up without them.

## Vault keys

Fill with `ob-plugin vault phone-agent SLUG=value` (write-only; never echo the value).
The user can also set them on the dashboard: Plugins tab → Settings →
Vault keys (the agent never sees the values either way).

Twilio (active when `phone_provider=twilio`):

- `phone-agent-twilio-sid` — Twilio Account SID (alternative to the secret setting).
- `phone-agent-twilio-token` — Twilio Auth Token.
- `phone-agent-twilio-phone` — the Twilio phone number.

SignalWire (active when `phone_provider=signalwire`):

- `phone-agent-signalwire-project` — Project ID (alternative to the secret setting).
- `phone-agent-signalwire-token` — API token.
- `phone-agent-signalwire-phone` — the SignalWire phone number.
- `phone-agent-signalwire-signing-key` — signing key, for webhook verification.

Either provider:

- `xai-api-key` — xAI key; the shared `xai` slug on the Config page Keys tab is read
  automatically if this one is empty.

## Walkthrough

1. Check what is missing: `ob-plugin-phone-agent-status`.
2. Shared xAI key: usually already present (used by image/video too). If not, ask
   them to add it on the Config page Keys tab or fill `xai-api-key` in the vault.
3. Telephony account — only the ACTIVE provider's pieces are needed:
   - Twilio: open console.twilio.com, copy the Account SID and Auth Token into the
     vault slugs above (or the Plugins page secret fields), and buy one phone
     number. Ask for voice-enabled numbers in the countries they will call.
   - SignalWire: open dashboard.signalwire.com, copy the Space name, the Project
     ID and the API token (Voice scope) into the settings/vault slugs, and buy
     one voice-enabled phone number.
4. Public URL: with `auto_tunnel` on, nothing to do — the tunnel comes up by
   itself and, for Twilio, the number webhooks are wired automatically. Check
   with `ob-plugin-phone-agent-tunnel status`. For a manual endpoint instead,
   set `public_base` to the provider-reachable URL and wire the number by hand.
5. Wire the number only in the manual case above, in the ACTIVE provider's
   console, on the number, set
   “A call comes in” to `<public_base>/twilio/voice` (Twilio) or
   `<public_base>/signalwire/voice` (SignalWire), HTTP POST. Optional status
   callback: `/twilio/status` or `/signalwire/status`.
6. Webhook signatures are ALWAYS enforced (fail closed): Twilio needs the
   Auth Token configured (it doubles as the signing key), SignalWire needs the
   Signing Key — without it, incoming SignalWire calls are refused with 403.
   The legacy `*_verify` flags are display-only; the mock scripts sign their
   posts, so sandbox replays keep working.
   The `/media` audio bridge is always token-gated: the server bakes a
   per-call HMAC token into the wss stream URL it hands the provider, so
   outside parties cannot open it, converse with the agent or spend xAI
   credits — no configuration needed.
7. Test: `ob-plugin-phone-agent-call --to "+1…" --mission "…"` — add
   `--voice`/`--model`/`--instructions`/`--from`/`--phone-provider`/`--timeout`
   to override any call parameter for this mission. Then check the Missions
   tab for the report. From a thread, just ask: “appelle … et …”.

## Incoming calls: what the agent does now

- **It leads.** The agent speaks first (greeting at answer), asks who is calling
  and what they need, re-engages after ~9 s of mutual silence (max 3 prompts),
  and follows whispered notes immediately.
- **Whispers** (dashboard live call → "Whisper an instruction to the agent…")
  are queued while the agent is speaking and always reach the model.
- **Messages.** When the user is unavailable or the caller asks to leave a
  message, the agent says so, beeps, records the caller, and stores
  `voicemail-<CallSid>.wav` in the plugin data folder — the call log shows a
  "voicemail" tag, the transcript keeps the text, and a notification carries
  the message. With `auto_answer=false` the line itself is a voicemail box
  (TwiML `<Record>` → `/voicemail` webhook → same storage + notification).

- **Hang-up guardrail.** On an incoming call the agent cannot end the call
  itself until the caller said goodbye or a voicemail message was taken — the
  first premature `hang_up_call` is refused and the model is told to keep
  helping. Garbled whispered notes never trigger a hang-up either: the agent
  is told to ask the caller a natural question instead of inventing.
