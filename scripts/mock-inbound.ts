#!/usr/bin/env bun
/**
 * phone-agent — mock INBOUND caller for local stress tests. NOT installed.
 *
 * Replays Justin's exact scenario end to end without Twilio:
 *   1. fires the /voice webhook (incoming call)
 *   2. connects the media WebSocket with the QUERY STRIPPED (Twilio edge
 *      behavior — this is what used to mislabel calls as "out")
 *   3. measures answer latency: webhook response → FIRST agent audio
 *   4. speaks French (espeak), asks to leave a message, speaks it after the
 *      beep, then stays silent so the bridge's end-of-message detection fires
 *   5. fires the /status webhook to settle the call record
 *
 * Usage: bun scripts/mock-inbound.ts [pageServerPort]
 * Requires scripts/mock-xai.ts running with MOCK_SCENARIO=inbound.
 */
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { createHmac } from "node:crypto";

const PORT = Number(process.argv[2] ?? 4791);
const VARIANT = process.env.TEST_VARIANT || ""; // "bye" = caller asks to hang up instead of leaving a message
const BASE = `http://127.0.0.1:${PORT}`;
const CALLSID = "CAtest" + Math.random().toString(36).slice(2, 10);
const FROM = "+14185550101";
const TO = "+12295550123";

/* Verification is ON by default now: the mock must SIGN its webhook posts
 * exactly like Twilio does (HMAC-SHA1 over publicBase + path + sorted params),
 * using the sandbox config's public_base + auth token. */
const SANDBOX_ID = process.env.OPEN_BOT_PLUGIN_ID || "phone-agent-test";
let signBase = BASE;
let authToken = "";
try {
  const cfg = JSON.parse(readFileSync(`${process.env.HOME}/.config/open-bot/plugin-${SANDBOX_ID}.json`, "utf8")) as any;
  signBase = String(cfg.settings?.public_base || BASE).trim().replace(/\/+$/, "");
  authToken = String(cfg.settings?.twilio_auth_token || cfg.vault?.["phone-agent-twilio-token"] || "").trim();
} catch {}

function twilioSignature(fullUrl: string, params: Record<string, string>): string {
  const data = Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], fullUrl);
  return createHmac("sha1", authToken).update(data).digest("base64");
}

function log(...a: unknown[]) {
  console.log("[mock-inbound]", ...a);
}
const fail = (msg: string): never => {
  console.error("[mock-inbound] FAIL:", msg);
  process.exit(1);
};

/* espeak-ng → 8 kHz mulaw 20 ms chunks; [] when espeak is unavailable */
function speak(text: string): string[] {
  try {
    const wav = "/tmp/opencode/mock-inbound.wav";
    Bun.spawnSync(["espeak-ng", "-v", "fr", "-s", "140", "-w", wav, text]);
    const data = readFileSync(wav);
    if (data.length < 44 || data.toString("ascii", 0, 4) !== "RIFF") return [];
    const rate = data.readUInt32LE(24), bits = data.readUInt16LE(34), ch = data.readUInt16LE(22);
    if (bits !== 16 || ch !== 1) return [];
    const n = (data.length - 44) >> 1;
    const outLen = Math.floor((n * 8000) / rate);
    const pcm = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const t = (i * rate) / 8000, i0 = Math.floor(t), fr = t - i0;
      const a = data.readInt16LE(44 + i0 * 2), b = i0 + 1 < n ? data.readInt16LE(44 + (i0 + 1) * 2) : a;
      pcm[i] = Math.round(a + (b - a) * fr);
    }
    // mulaw encode
    const BIAS = 0x84, CLIP = 32635;
    const out = Buffer.alloc(pcm.length);
    for (let i = 0; i < pcm.length; i++) {
      let x = pcm[i];
      const sign = x < 0 ? 0x80 : 0x00;
      if (sign) x = -x;
      if (x > CLIP) x = CLIP;
      x += BIAS;
      let e = 7, m = 0x4000;
      while (e > 0 && (x & m) === 0) { e--; m >>= 1; }
      out[i] = ~(sign | (e << 4) | ((x >> (e + 3)) & 0x0f)) & 0xff;
    }
    const chunks: string[] = [];
    for (let off = 0; off < out.length; off += 160) chunks.push(out.subarray(off, off + 160).toString("base64"));
    return chunks;
  } catch {
    return [];
  }
}
const SILENCE = Buffer.alloc(160, 0xff).toString("base64"); // mulaw zero

async function postForm(path: string, params: Record<string, string>): Promise<string> {
  if (!authToken) fail("no twilio_auth_token in the sandbox config — cannot sign the webhook (verification is on by default)");
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    "x-twilio-signature": twilioSignature(signBase + path, params),
  };
  const res = await fetch(BASE + path, {
    method: "POST",
    headers,
    body: new URLSearchParams(params).toString(),
  });
  if (res.status !== 200) fail(path + " → HTTP " + res.status);
  return res.text();
}

/* ---- run ---- */
const t0 = Date.now();
const twiml = await postForm("/twilio/voice", { CallSid: CALLSID, From: FROM, To: TO, Called: TO, Caller: FROM });
const tWebhook = Date.now() - t0;
log("webhook /voice →", tWebhook + "ms");
if (!twiml.includes("<Stream url=")) fail("no <Stream> in TwiML: " + twiml.slice(0, 200));
if (!twiml.includes('<Parameter name="dir" value="in"/>')) fail("TwiML missing dir=in Parameter");
log("TwiML has dir=in ✓");

// Twilio edge strips the wss query — connect WITHOUT it (the regression under test)
const raw = twiml.match(/<Stream url="([^"]+)"/)![1].replace(/&amp;/g, "&");
const wsUrl = raw.split("?")[0].replace(/^wss/i, "ws");
log("caller WS (queryless) →", wsUrl);

let firstAudioAt = 0;
let mediaLog: { at: number; bytes: number }[] = [];
let gotThanks = false;
const ws = new WebSocket(wsUrl);
let seq = 100;

const sendMedia = (payload: string) => {
  if (ws.readyState !== 1) return;
  ws.send(JSON.stringify({ event: "media", sequenceNumber: String(++seq), media: { track: "inbound", chunk: "c", timestamp: "0", payload } }));
};
let speaking = 0; // >0 while scripted speech is on the wire — pause the room tone (single audio track, like a real line)
const playChunks = (chunks: string[]) => {
  speaking++;
  chunks.forEach((p, i) => setTimeout(() => {
    sendMedia(p);
    if (i === chunks.length - 1) speaking--;
  }, i * 20));
};

ws.addEventListener("open", () => {
  // The per-call media token rides the TwiML <Parameter> — echo it back like a
  // real provider does, even on the queryless (stripped) connection.
  const mediaToken = twiml.match(/<Parameter name="t" value="([a-f0-9]{64})"\/>/)?.[1];
  if (!mediaToken) fail("TwiML missing 64-hex t Parameter");
  ws.send(JSON.stringify({
    event: "start", sequenceNumber: "1", streamSid: "MSmock", start: {
      streamSid: "MSmock", accountSid: "ACmock", callSid: CALLSID, tracks: ["inbound"],
      customParameters: { callSid: CALLSID, dir: "in", from: FROM, to: TO, t: mediaToken },
    }, streamSid: "MSmock",
  }));
  log("stream started — waiting for the agent's greeting…");
  // continuous room tone like a real line (keeps the bridge fed, stays silent)
  const toneTimer = setInterval(() => { if (!speaking) sendMedia(SILENCE); }, 20);
  // line 1: JUST the name — the exact case that used to end the call
  const askTimer = setInterval(() => {
    if (firstAudioAt) {
      clearInterval(askTimer);
      setTimeout(() => {
        log("caller: says their name");
        playChunks(speak("Miguel."));
        // line 2: the actual need, a moment later
        setTimeout(() => {
          if (VARIANT === "bye") {
            log("caller: goodbye — asks the agent to hang up");
            playChunks(speak("Non merci, je vais vous laisser, tu peux raccrocher."));
          } else {
            log("caller: asking to leave a message");
            playChunks(speak("Bonjour, est-ce que je pourrais laisser un message à Justin s'il vous plaît?"));
          }
        }, 3500);
      }, 400);
    }
  }, 100);
  // line 2: the message, right after the beep (media burst from the bridge)
  let beepSeen = 0;
  const msgCheck = setInterval(() => {
    const now = Date.now();
    const recent = mediaLog.filter((m) => now - m.at < 1500);
    if (!beepSeen && recent.length >= 10) {
      beepSeen = now;
      log("caller: beep heard — leaving the message");
      setTimeout(() => playChunks(speak("Oui c'est Coralie. Dis à Justin que je passerai demain vers dix heures. Merci beaucoup!")), 300);
    }
    // after the message: hold ~5 s of silence so end-of-message detection fires
    if (beepSeen && now - (beepSeen + 9000) > 0 && !gotThanks) {
      // waiting for thanks — nothing to do, tone continues
    }
  }, 100);
  setTimeout(() => clearInterval(toneTimer), 120000);
});

ws.addEventListener("message", (ev) => {
  let m: any;
  try { m = JSON.parse(String(ev.data)); } catch { return; }
  if (m.event === "media") {
    mediaLog.push({ at: Date.now(), bytes: String(m.media?.payload || "").length });
    if (!firstAudioAt) {
      firstAudioAt = Date.now();
      log("FIRST agent audio (greeting) at +" + (firstAudioAt - t0) + "ms after webhook");
    }
  } else if (m.event === "stop") {
    log("stream stopped by bridge");
  }
});
ws.addEventListener("close", () => log("caller WS closed. agent audio chunks:", mediaLog.length));

/* ---- settle the call like Twilio's status callback ---- */
const results: string[] = [];
const ok = (k: string, cond: boolean, detail = "") => {
  results.push((cond ? "PASS " : "FAIL ") + k + (detail ? " — " + detail : ""));
  if (!cond) process.exitCode = 1;
};

await new Promise((r) => setTimeout(r, 20000));
// Operator whisper (Justin's exact complaint) — sent mid-call, after the thanks
const wh = await fetch(BASE + "/api/whisper", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ callSid: CALLSID, text: "Dis à l'appelant que Justin rappellera demain à quatorze heures." }),
});
const whRes = await wh.json().catch(() => ({}));
ok("whisper accepted by server", whRes.ok === true, JSON.stringify(whRes).slice(0, 80));
await new Promise((r) => setTimeout(r, 4000));
try { ws.close(); } catch {}
await postForm("/twilio/status", { CallSid: CALLSID, CallStatus: "completed", CallDuration: "45", From: FROM, To: TO });

/* ---- assertions against the sandbox data dir ---- */
const dataDir = process.env.HOME + "/.open-bot/pages-data/phone-agent-test";
const callsFile = dataDir + "/calls.json";
if (!existsSync(callsFile)) fail("no calls.json in sandbox data dir");
const calls = JSON.parse(readFileSync(callsFile, "utf8")) as any[];
const rec = calls.find((c) => c.callSid === CALLSID);
if (!rec) fail("call not in calls.json: " + CALLSID);

ok("latency greeting", !!firstAudioAt && firstAudioAt - t0 < 8000, firstAudioAt ? (firstAudioAt - t0) + "ms (was 12000-20000ms)" : "no audio");
ok("direction=in kept", rec.direction === "in", "direction=" + rec.direction);
ok("status completed", rec.status === "completed", rec.status);
ok("answered flag", rec.answered === true, String(rec.answered));
const detail = JSON.parse(readFileSync(dataDir + "/call-" + CALLSID + ".json", "utf8"));
const trText = (detail.transcript || []).map((t: any) => t.text).join(" | ");
const agentText2 = (detail.transcript || []).filter((t: any) => t.role === "agent").map((t: any) => t.text).join(" | ");
const hangPath = "/tmp/opencode/mock-xai-hangup.json";
if (existsSync(hangPath)) {
  const hang = JSON.parse(readFileSync(hangPath, "utf8"));
  ok("premature hang_up_call blocked", hang.refused === true, hang.output);
  unlinkSync(hangPath);
} else fail("no hang-up attempt marker — mock did not replay the bug case");
if (VARIANT === "bye") {
  const byePath = "/tmp/opencode/mock-xai-bye.json";
  if (existsSync(byePath)) {
    const bye = JSON.parse(readFileSync(byePath, "utf8"));
    ok("goodbye hang_up_call allowed", bye.allowed === true, bye.output);
    unlinkSync(byePath);
  } else fail("no goodbye-hangup marker");
  ok("no voicemail in bye variant", rec.voicemail !== true);
  ok("call completed", rec.status === "completed", rec.status);
} else {
  ok("transcript has the message", /Coralie/i.test(trText) && /dix heures|demain/i.test(trText), trText.slice(0, 160));
  ok("transcript has vm turn", /message pour/i.test(trText));
  const voicemailFile = rec.voicemailFile ? dataDir + "/" + rec.voicemailFile : "";
  ok("voicemail file saved", !!voicemailFile && existsSync(voicemailFile), voicemailFile || "none");
  if (voicemailFile && existsSync(voicemailFile)) {
    const buf = readFileSync(voicemailFile);
    ok("voicemail is RIFF/WAVE", buf.toString("ascii", 0, 4) === "RIFF", (buf.length / 1024).toFixed(1) + "KB, " + rec.voicemailSec + "s");
    ok("voicemailSec plausible", (rec.voicemailSec ?? 0) >= 2, String(rec.voicemailSec));
  }
  ok("whisper echoed into the call", /entendu/i.test(agentText2) && /quatorze heures/i.test(agentText2), agentText2.slice(-140));
}
ok("agent asked what the caller needs", /que puis-je faire/i.test(agentText2), agentText2.slice(0, 140));
const sessPath = "/tmp/opencode/mock-xai-session.json";
if (existsSync(sessPath)) {
  const sess = JSON.parse(readFileSync(sessPath, "utf8"));
  ok("session tools have take_message", (sess.tools || []).includes("take_message"), JSON.stringify(sess.tools));
  ok("instructions sent to model", String(sess.instructions || "").length > 40);
  unlinkSync(sessPath);
} else fail("no mock-xai session dump");
// muting: between the beep burst and the thanks there must be a silent gap
const gap = (() => {
  const times = mediaLog.map((m) => m.at);
  if (times.length < 3) return -1;
  let best = 0;
  for (let i = 1; i < times.length; i++) best = Math.max(best, times[i] - times[i - 1]);
  return best;
})();
ok("agent muted during message (audio gap)", gap >= 3500, "largest gap " + gap + "ms");

console.log("\n=== RESULTS " + CALLSID + " ===");
for (const r of results) console.log(r);
console.log("media timeline (ms after webhook):", mediaLog.map((m) => m.at - t0).join(","));
process.exit(process.exitCode || 0);
