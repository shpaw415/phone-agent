# Phone Agent

An open-bot plugin that places and answers **real phone calls** with an AI
voice agent. Give it a mission in any chat thread — "call the pharmacy and
refill my prescription", "order a pizza" — and it dials, speaks with the
person on the other end in their language, and reports back in the thread.
Incoming calls can be answered automatically or routed to a voicemail box.

Built on Twilio or SignalWire for telephony and an xAI Grok Voice model for
speech-to-speech conversation. Calls use your own provider account and your
own xAI key — normal billing applies.

## What you get

- **Missions from any thread** — place a call with a phone number and a
  plain-language mission; the agent reports back when it hangs up.
- **Live dashboard** — follow the transcript in real time, whisper private
  notes to the agent (the caller never hears them), or hang up with one click.
  Finished calls land in a history table with duration, status and voicemail
  tags; a checklist shows exactly what setup is still missing.
- **Voicemail** — when auto-answer is off, incoming calls record a message
  (up to 2 minutes) that you get as a notification and can play later.
- **Self-healing public endpoint** — a managed tunnel keeps the provider
  webhooks wired across restarts, and the tunnel supervisor re-wires the
  number automatically after endpoint changes.
- **Guided tour** — a bilingual (EN/FR) tour on first open, replayable anytime.

## Requirements

- An open-bot desktop.
- A Twilio account (Account SID, Auth Token, a purchased number) **or** a
  SignalWire Space (Project ID, API token, number).
- An xAI API key with Grok Voice access.
- A public endpoint URL for provider webhooks (the built-in tunnel sets one up
  automatically).

## Security model

- Every telephony webhook is POST-only and verified against the provider's
  own signing credentials, fail closed.
- Media streams authenticate with single-use, call-bound tokens; replays and
  duplicate sockets are refused, and queryless connections stay inert until a
  verified webhook record exists.
- Dashboard APIs require the dashboard page token and fail closed without one;
  transcripts, voicemail audio and numbers stay on your desktop.

## Install

Install from the open-bot marketplace, or from a checkout:

```sh
ob-plugin validate ~/plugins-create/phone-agent
ob-plugin install --path ~/plugins-create/phone-agent
```

Then follow **CONFIG.md** (also shown in the dashboard's Settings tab) to set
the provider credentials, the xAI key and the public endpoint. The dashboard
checklist tells you exactly what is still missing, and the setup skill walks
the configuring agent through the same steps.

## Source & releases

Source and releases live at [shpaw415/phone-agent](https://github.com/shpaw415/phone-agent);
each marketplace version is built from its matching `v<version>` release tag.
See [CHANGELOG.md](CHANGELOG.md) for what changed in each release.
