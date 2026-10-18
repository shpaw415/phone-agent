#!/usr/bin/env bun
/**
 * phone-agent — mock Twilio for local stress tests. NOT installed.
 *
 * Mimics enough of Twilio to exercise the plugin end to end without a real
 * Twilio account:
 *   - REST API (POST Calls.json, POST Calls/<sid>.json) on MOCK_PORT (default 4090)
 *   - fires the plugin webhooks (Url / StatusCallback from the request)
 *   - plays the remote caller: opens the media WebSocket, sends speech-shaped
 *     audio (440 Hz bursts), logs the agent audio that comes back.
 *
 * Usage: bun scripts/mock-twilio.ts [port]
 * Point the plugin at it: ob-plugin settings phone-agent twilio_base=http://127.0.0.1:4090
 * and public_base=http://127.0.0.1:<page server port>
 */
import { createServer } from "node:http";

const PORT = Number(process.argv[2] ?? 4090);

// Refuse to double-start: a zombie instance holding the port poisons tests.
try {
  const h = await fetch(`http://127.0.0.1:${PORT}/healthz`, { signal: AbortSignal.timeout(800) });
  if (h.ok) {
    console.error(`[mock-twilio] port ${PORT} already serving — kill the old instance first (fuser -k ${PORT}/tcp)`);
    process.exit(1);
  }
} catch {}

/* ---- mulaw encode (8k) + speech-shaped caller audio ---- */
function pcmToMulaw(pcm: Int16Array): Buffer {
  const BIAS = 0x84;
  const CLIP = 32635;
  const out = Buffer.alloc(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    let x = pcm[i];
    const sign = x < 0 ? 0x80 : 0x00;
    if (sign) x = -x;
    if (x > CLIP) x = CLIP;
    x += BIAS;
    let exponent = 7;
    let expMask = 0x4000;
    while (exponent > 0 && (x & expMask) === 0) {
      exponent--;
      expMask >>= 1;
    }
    const mantissa = (x >> (exponent + 3)) & 0x0f;
    out[i] = ~(sign | (exponent << 4) | mantissa) & 0xff;
  }
  return out;
}

/** Synthesize a spoken utterance: espeak-ng → 8 kHz mulaw chunks (20 ms each).
 *  Returns [] if espeak-ng is unavailable. */
function speak(text: string): string[] {
  try {
    const wav = `/tmp/opencode/mock-caller.wav`;
    Bun.spawnSync(["espeak-ng", "-v", "en-US", "-s", "145", "-w", wav, text]);
    const data = require("node:fs").readFileSync(wav);
    // parse minimal WAV header
    if (data.length < 44 || data.toString("ascii", 0, 4) !== "RIFF") return [];
    const rate = data.readUInt32LE(24);
    const bits = data.readUInt16LE(34);
    const channels = data.readUInt16LE(22);
    if (bits !== 16 || channels !== 1) return [];
    const pcmStart = 44;
    const n = (data.length - pcmStart) >> 1;
    // resample to 8 kHz (linear)
    const outLen = Math.floor((n * 8000) / rate);
    const pcm = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const t = (i * rate) / 8000;
      const i0 = Math.floor(t);
      const fr = t - i0;
      const a = data.readInt16LE(pcmStart + i0 * 2);
      const b = i0 + 1 < n ? data.readInt16LE(pcmStart + (i0 + 1) * 2) : a;
      pcm[i] = Math.round(a + (b - a) * fr);
    }
    const mulaw = pcmToMulaw(pcm);
    const chunks: string[] = [];
    for (let off = 0; off < mulaw.length; off += 160) chunks.push(mulaw.subarray(off, off + 160).toString("base64"));
    return chunks;
  } catch {
    return [];
  }
}

/* ---- active simulated calls ---- */
type SimCall = {
  sid: string;
  to: string;
  from: string;
  webhookUrl: string;
  statusCb: string;
  ws?: WebSocket;
  startedAt: number;
  speakTimer?: ReturnType<typeof setInterval>;
  markTimer?: ReturnType<typeof setInterval>;
  gotAudio: number;
  gotAgentText: number;
  hangupBy?: string;
};
const calls = new Map<string, SimCall>();

function log(...a: unknown[]) {
  console.log("[mock-twilio]", ...a);
}

const digitsOnly = (s: string) => String(s || "").replace(/\D+/g, "");

async function postForm(url: string, params: Record<string, string>) {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
    });
    const text = await res.text();
    log("webhook →", res.status, url.slice(0, 120), text.slice(0, 160).replace(/\n/g, ""));
    return text;
  } catch (e) {
    log("webhook FAILED", url.slice(0, 120), String(e).slice(0, 120));
    return "";
  }
}

/** Connect the simulated caller to the plugin media WS and speak. Twilio does
 *  not rebuild the stream URL: it echoes the wss URL from the TwiML — token
 *  and query included. So we parse it out of the webhook response. */
function connectCaller(c: SimCall, twiml: string) {
  const m = twiml.match(/<Stream url="([^"]+)"/);
  if (!m) {
    log("caller: no <Stream> in TwiML — nothing to connect");
    return;
  }
  const streamUrl = m[1].replace(/&amp;/g, "&");
  log("caller WS →", streamUrl.slice(0, 110));
  let ws: WebSocket;
  try {
    ws = new WebSocket(streamUrl);
  } catch (e) {
    log("caller WS failed:", String(e).slice(0, 120));
    return;
  }
  c.ws = ws;
  const u = new URL(streamUrl.replace(/^ws/i, "http"));
  const q = u.searchParams;
  let streamSid = "MS" + Math.random().toString(36).slice(2, 10);
  let chunk = 0;
  ws.addEventListener("open", () => {
    ws.send(
      JSON.stringify({
        event: "start",
        sequenceNumber: "1",
        start: {
          streamSid,
          accountSid: "ACmock",
          callSid: c.sid,
          tracks: ["inbound"],
          customParameters: Object.fromEntries(q.entries()),
        },
        streamSid,
      }),
    );
    log("caller: stream started");
    // the scripted "callee": a restaurant answering, then taking the order, then goodbye
    const lines = [
      "Hello, thank you for calling Pizza Palace. How can I help you today?",
      "Sure! One large pepperoni pizza for pickup at six PM. That will be eighteen fifty.",
      "Perfect, one large pepperoni at six PM. See you then. Bye bye!",
    ];
    let li = 0;
    let chunk = 0;
    let seq = 100;
    const sayLine = () => {
      if (li >= lines.length || ws.readyState !== 1) {
        if (c.speakTimer) clearInterval(c.speakTimer);
        return;
      }
      const chunks = speak(lines[li++]);
      if (!chunks.length) {
        log("caller: espeak unavailable — no speech");
        if (c.speakTimer) clearInterval(c.speakTimer);
        return;
      }
      log(`caller: line ${li} (${chunks.length} chunks)`);
      chunks.forEach((payload, i) => {
        setTimeout(() => {
          if (ws.readyState === 1)
            ws.send(
              JSON.stringify({
                event: "media",
                sequenceNumber: String(++seq),
                media: { track: "inbound", chunk: String(++chunk), timestamp: String(i * 20), payload },
              }),
            );
        }, i * 20);
      });
    };
    sayLine();
    c.speakTimer = setInterval(sayLine, 14000);
  });
  ws.addEventListener("message", (ev) => {
    let m: any;
    try {
      m = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    if (m.event === "media") {
      c.gotAudio++;
      if (c.gotAudio === 1) log("caller: FIRST agent audio received ✓");
    } else if (m.event === "mark") {
      // ignore
    }
  });
  ws.addEventListener("close", () => log("caller: WS closed. agent audio chunks:", c.gotAudio));
  ws.addEventListener("error", () => log("caller: WS error"));
}

function completeCall(c: SimCall, status: string) {
  if (c.speakTimer) clearInterval(c.speakTimer);
  try {
    c.ws?.close();
  } catch {}
  const dur = Math.round((Date.now() - c.startedAt) / 1000);
  setTimeout(() => {
    postForm(c.statusCb, {
      CallSid: c.sid,
      CallStatus: status,
      CallDuration: String(dur),
      From: c.from,
      To: c.to,
    });
  }, 400);
}

/* ---- fake REST API ---- */

function readBody(req: any): Promise<string> {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (d: Buffer) => (b += d));
    req.on("end", () => resolve(b));
  });
}

/* Fake phone number so the tunnel supervisor can be exercised end to end.
 * Its wiring updates land in /tmp/opencode/mock-twilio-numbers.json. */
const NUMBER_SID = "PNmock00000000000000000000000001";
const NUMBER = process.env.MOCK_PHONE || "+15550001234";
const numbersFile = "/tmp/opencode/mock-twilio-numbers.json";
const numbers: any[] = [
  { sid: NUMBER_SID, phone_number: NUMBER, voice_url: "", status_callback: "", voice_method: "POST" },
];
function saveNumbers() {
  try {
    require("node:fs").writeFileSync(numbersFile, JSON.stringify(numbers, null, 1));
  } catch {}
}

createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  const p = url.pathname;
  if (req.method === "GET" && (p === "/healthz" || p === "/")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ mock: "twilio", activeCalls: calls.size }));
    return;
  }
  const isNumList = req.method === "GET" && p.endsWith("/IncomingPhoneNumbers.json");
  if (req.method !== "POST" && !isNumList) {
    res.writeHead(404).end();
    return;
  }
  const body = await readBody(req);
  const params: Record<string, string> = {};
  new URLSearchParams(body).forEach((v, k) => (params[k] = v));

  if (p.endsWith("/Calls.json")) {
    const sid = "CA" + Math.random().toString(36).slice(2, 12);
    const c: SimCall = {
      sid,
      to: params.To || "+15550000000",
      from: params.From || "+15551111111",
      webhookUrl: params.Url || "",
      statusCb: params.StatusCallback || "",
      startedAt: Date.now(),
      gotAudio: 0,
      gotAgentText: 0,
    };
    calls.set(sid, c);
    log("POST Calls.json →", sid, "to", c.to, "webhook", c.webhookUrl.slice(0, 80));
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ sid, status: "queued", to: c.to, from: c.from }));
    // ring ~700 ms, then answer and fire the answer webhook
    setTimeout(async () => {
      const twiml = await postForm(c.webhookUrl, {
        CallSid: sid,
        CallStatus: "in-progress",
        From: c.from,
        To: c.to,
        Called: c.to,
        Caller: c.from,
      });
      connectCaller(c, twiml);
    }, 700);
    return;
  }

  const mHangup = p.match(/\/Calls\/(CA[^/]+)\.json$/);
  if (mHangup) {
    const c = calls.get(mHangup[1]);
    log("POST hangup for", mHangup[1], c ? "(known)" : "(unknown)");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ sid: mHangup[1], status: params.Status || "completed" }));
    if (c && !c.hangupBy) {
      c.hangupBy = "rest";
      completeCall(c, "completed");
    }
    return;
  }

  /* number wiring — used by the tunnel supervisor's re-wire pass */
  if (p.endsWith("/IncomingPhoneNumbers.json") && req.method === "GET") {
    const want = digitsOnly(url.searchParams.get("PhoneNumber") || "");
    const found = numbers.filter((n) => !want || digitsOnly(n.phone_number) === want);
    log("GET IncomingPhoneNumbers →", found.length, "match(es)");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ incoming_phone_numbers: found }));
    return;
  }
  const mNum = p.match(/\/IncomingPhoneNumbers\/(PN[^/]+)\.json$/);
  if (mNum && req.method === "POST") {
    const n = numbers.find((x) => x.sid === mNum[1]);
    if (!n) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 20404, message: "mock: number not found" }));
      return;
    }
    if (params.VoiceUrl !== undefined) n.voice_url = params.VoiceUrl;
    if (params.VoiceMethod !== undefined) n.voice_method = params.VoiceMethod;
    if (params.StatusCallback !== undefined) n.status_callback = params.StatusCallback;
    if (params.StatusCallbackMethod !== undefined) n.status_callback_method = params.StatusCallbackMethod;
    saveNumbers();
    log("number wired →", n.voice_url);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(n));
    return;
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ code: 404, message: "mock: not found " + p }));
}).listen(PORT, () => log(`mock Twilio REST on http://127.0.0.1:${PORT}`));

/* auto-complete calls after 90 s so tests never leak */
setInterval(() => {
  for (const c of calls.values()) {
    if (!c.hangupBy && Date.now() - c.startedAt > 90_000) {
      log("auto-completing", c.sid);
      c.hangupBy = "timeout";
      completeCall(c, "completed");
    }
  }
}, 5000);
