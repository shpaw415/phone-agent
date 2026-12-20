// Media bridge: provider mulaw 8k <-> xAI realtime pcm16 24k.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CallRec, MissionParams, Turn } from "./core.ts";
// @ts-ignore — bin name when installed, sibling name in a checkout
const core = await import("./ob-plugin-phone-agent-core.ts").catch(() => import("./core.ts"));
const {
  MAX_CALL_SEC, DEFAULT_MODEL, DEFAULT_VOICE, DATA_DIR,
  conf, loadMissions, loadDetail, readJson, upsertSummary, writeJsonFile, saveDetail,
  mulawToPcm, pcmToMulawB64, upsample3, downsample3, pcmToB64, b64ToPcm, notify,
  hangupCall, spawnWorker, spawnDetachedThread, dropCallRecords, TERMINAL, mediaToken,
} = core;

export type Bridge = {
  twilio: any; // Bun ServerWebSocket
  streamSid: string;
  callSid: string;
  dir: "in" | "out";
  missionId?: string;
  params: MissionParams; // per-mission overrides
  xai?: WebSocket;
  xaiReady: boolean;
  xaiTries: number;
  queuedIn: string[]; // b64 mulaw buffered until xAI connects
  rec: CallRec;
  agentBuf: string;
  saveDirty: boolean;
  delegations: Map<string, { id: string; tries: number }>;
  startedAt: number;
  timer: ReturnType<typeof setInterval> | null;
  inert?: boolean; // queryless upgrade not yet identified by a "start" event
   responseActive?: boolean; // a model response is being generated
   pendingResponse?: string | null; // queued response.create (whisper/nudge/tool)
   pendingInstructions?: string; // targeted instructions for the queued response
   sessionReady?: boolean; // xAI confirmed session.created — opener may fire
   openerPending?: boolean; // greeting queued until the session exists
   fireOpener?: () => void; // sends the queued greeting exactly once
  lastFlowAt: number; // last moment anyone spoke (speech, transcript, agent audio)
   nudges: number; // consecutive silence prompts sent without caller reply
   hangupDenied?: boolean; // inbound hang_up_call already refused once
   warm?: boolean; // pre-opened during ringing — no media socket bound yet
   queryT?: string; // media token from the wss upgrade query (compat path)
  voicemail?: {
    callId: string; // xAI function_call id to answer when the message is complete
    recording: boolean; // capturing caller audio (agent muted)
    chunks: string[]; // raw mulaw b64, 20 ms each
    quietMs: number; // trailing silence for end-of-message detection
    speech: boolean; // did the caller actually say anything
    startedAt: number;
    text: string[]; // caller transcript captured during the message
    finalized: boolean;
  };
};

export const bridges = new Map<string, Bridge>(); // by callSid
const vmTimers = new Map<string, ReturnType<typeof setTimeout>>(); // voicemail grace windows
// Media tokens already burned by an accepted start: one stream per call — a
// replayed start (same token, or even the same socket identity) is refused.
const usedStarts = new Map<string, number>();

function missionOf(missionId?: string) {
  return missionId ? loadMissions().find((x) => x.id === missionId) : undefined;
}
function missionParams(missionId?: string): MissionParams {
  return missionOf(missionId)?.params ?? {};
}

function buildInstructions(dir: "in" | "out", missionId?: string, params: MissionParams = {}): string {
  const c = conf();
  let text = params.instructions || c.instructions || "You are a phone agent making and receiving real phone calls on behalf of its user.";
  // The agent LEADS every call: it speaks first, sets the pace, asks questions
  // and never abandons the line to dead air.
  text +=
    "\n\nLEAD THIS CALL: you drive the conversation — speak first, set the agenda, ask questions, keep it moving. " +
    "Never leave more than a few seconds of silence: if the other side goes quiet, politely prompt them and move forward. " +
    "One idea per sentence. " +
    "A whispered note from your operator is INTERNAL coaching: apply it naturally in your own words, and NEVER mention it, quote it, or allude to it to the caller — never say things like 'I can't say that'. " +
    "If a note arrives garbled or makes no sense, silently ignore it and keep helping the caller naturally; another note may follow.";
  if (dir === "out") {
    const m = missionOf(missionId)?.mission;
    if (m)
      text +=
        "\n\nCURRENT MISSION — work toward it during this call:\n" +
        m +
        "\nConfirm important details out loud. When the mission is complete or clearly impossible, say a short spoken summary of the outcome, say goodbye, and use the hang_up_call tool.";
  } else {
    text +=
      "\n\nYou just answered an incoming call on this line: take charge of it. Greet briefly, ask who is calling and what they need, and steer the conversation. " +
      "After the caller gives their name, ALWAYS ask what they need before anything else — a name alone is never a finished call. " +
      "Never end an incoming call yourself: the caller decides when it ends (you may only end it right after taking a voicemail message or once they said goodbye). " +
      "If the user is unavailable or the caller asks to leave a message, say so in one sentence and use the take_message tool: " +
      "tell the caller to speak after the beep, then stay completely silent while they talk. " +
      "Always speak the caller's language.";
  }
  return text;
}

function toolDefs(b: Bridge): any[] {
  const caps = b.params.capabilities || conf().capabilities || "search the web, manage files, run code, use installed plugins";
  return [
    {
      type: "function",
      name: "delegate_openbot",
      description:
        "Delegate a task to the user's open-bot desktop and get the result during the call. The desktop can: " +
        caps + ". Pass a self-contained task in the caller's language.",
      parameters: {
        type: "object",
        properties: { task: { type: "string", description: "The task for the desktop agent, self-contained" } },
        required: ["task"],
      },
    },
    {
      type: "function",
      name: "start_thread",
      description:
        "Open a background thread on the user's open-bot desktop for follow-up work after the call. Tell the caller their request is being handled.",
      parameters: {
        type: "object",
        properties: { topic: { type: "string", description: "What the thread should handle, self-contained, in the user's language" } },
        required: ["topic"],
      },
    },
    {
      type: "function",
      name: "take_message",
      description:
        "Record a voicemail message for the user from the caller. Use when the user is unavailable or the caller " +
        "wants to leave a message. Tell the caller to speak after the beep, then stay completely silent while they " +
        "talk — the recording ends by itself after a pause. Then confirm the message will be passed on, say goodbye, " +
        "and use the hang_up_call tool.",
      parameters: { type: "object", properties: {} },
    },
    {
      type: "function",
      name: "hang_up_call",
      description: "End the phone call when the conversation is finished or the caller says goodbye.",
      parameters: { type: "object", properties: {} },
    },
  ];
}

export function addTurn(b: Bridge, role: Turn["role"], text: string) {
  text = text.trim();
  if (!text) return;
  const last = b.rec.transcript?.[b.rec.transcript.length - 1];
  if (last && last.role === role && last.text === text) return;
  b.rec.transcript = b.rec.transcript || [];
  b.rec.transcript.push({ role, text: text.slice(0, 2000), ts: new Date().toISOString() });
  b.saveDirty = true;
}
export function saveBridge(b: Bridge, force = false) {
  if (b.inert || (!force && !b.saveDirty)) return;
  b.saveDirty = false;
  b.rec.durationSec = Math.round((Date.now() - b.startedAt) / 1000);
  saveDetail(b.rec);
  upsertSummary(b.rec);
}
/** Persist a bridge update only while the bridge is still live in the map:
 *  a dropped bridge (terminal status callback, warm drop, re-key replacement)
 *  must never let an in-flight async failure resurrect its stale record over
 *  a settled terminal one — that used to turn finished calls back into
 *  phantom "ringing" entries (the stuck-state class of marketplace report
 *  c3198113). */
function saveBridgeIfLive(b: Bridge) {
  if (bridges.get(b.callSid) === b) saveBridge(b, true);
}
export function xaiSend(b: Bridge, obj: unknown) {
  try {
    b.xai?.send(JSON.stringify(obj));
  } catch {}
}

// Ask the model to speak. If a response is already being generated the request
// is queued and flushed when it completes — this is what used to drop whispers
// (and tool follow-ups) whenever the agent was mid-sentence. Optional targeted
// instructions ride along in the response object (nudges use them to avoid
// repeating the last sentence verbatim).
export function requestResponse(b: Bridge, tag: string, instructions?: string) {
  if (b.responseActive) {
    b.pendingResponse = tag;
    b.pendingInstructions = instructions;
    return;
  }
  xaiSend(b, instructions ? { type: "response.create", response: { instructions } } : { type: "response.create" });
}
function toolOutput(b: Bridge, callId: string, output: string) {
  xaiSend(b, {
    type: "conversation.item.create",
    item: { type: "function_call_output", call_id: callId, output: String(output).slice(0, 4000) },
  });
  requestResponse(b, "tool:" + callId);
}

export function pollDelegations(b: Bridge) {
  for (const [callId, d] of b.delegations) {
    d.tries++;
    const res = readJson<{ result?: string } | null>(`delegate-result-${d.id}.json`, null);
    if (res) {
      b.delegations.delete(callId);
      toolOutput(b, callId, String(res.result ?? "(empty response)"));
      try {
        require("node:fs").unlinkSync(`${DATA_DIR}/delegate-result-${d.id}.json`);
      } catch {}
    } else if (d.tries > Math.ceil(conf().delegate_timeout / 2)) {
      b.delegations.delete(callId);
      toolOutput(b, callId, "The task did not finish in time.");
    }
  }
}

/* Ephemeral tokens minted early (at webhook time) cut 1-2 s off answer latency:
 * the bridge consumes the prewarmed secret instead of waiting for its own mint
 * round-trip. Entries expire with the token (300 s lifetime). */
const minted = new Map<string, { token: string; at: number }>();
export async function prewarmToken(callSid: string) {
  if (!callSid || minted.has(callSid)) return;
  for (const [k, v] of minted) if (Date.now() - v.at > 240_000) minted.delete(k);
  const c = conf();
  if (!c.xaiKey) return;
  try {
    const res = await fetch((c.gatewayBase || "https://api.x.ai") + "/v1/realtime/client_secrets", {
      method: "POST",
      headers: { Authorization: `Bearer ${c.xaiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ expires_after: { seconds: 300 } }),
    });
    const text = await res.text();
    let j: any = text;
    try { j = JSON.parse(text); } catch {}
    const token = String(j?.value ?? j?.token ?? j?.client_secret?.value ?? j?.client_secret?.token ?? j?.ephemeral_token ?? j?.secret ?? "");
    if (token) minted.set(callSid, { token, at: Date.now() });
  } catch {}
}

function openXai(b: Bridge) {
  const c = conf();
  if (!c.xaiKey) {
    b.rec.error = "No xAI API key configured — the agent could not start.";
    addTurn(b, "agent", "(no xAI key — agent offline)");
    saveBridgeIfLive(b);
    return;
  }
  const pre = minted.get(b.callSid);
  if (pre && Date.now() - pre.at < 240_000) {
    minted.delete(b.callSid);
    connectXai(b, c, pre.token);
    return;
  }
  fetch((c.gatewayBase || "https://api.x.ai") + "/v1/realtime/client_secrets", {
    method: "POST",
    headers: { Authorization: `Bearer ${c.xaiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ expires_after: { seconds: 300 } }),
  })
    .then(async (res) => {
      const text = await res.text();
      let j: any = text;
      try { j = JSON.parse(text); } catch {}
      const token = String(j?.value ?? j?.token ?? j?.client_secret?.value ?? j?.client_secret?.token ?? j?.ephemeral_token ?? j?.secret ?? "");
      if (!token) {
        b.rec.error = "xAI token mint failed (" + res.status + "): " + String(text).slice(0, 160);
        saveBridgeIfLive(b);
        return;
      }
      connectXai(b, c, token);
    })
    .catch((e) => {
      b.rec.error = "xAI token mint error: " + String(e).slice(0, 160);
      saveBridgeIfLive(b);
    });
}

function connectXai(b: Bridge, c: ReturnType<typeof conf>, token: string) {
  b.xaiTries++;
  b.xaiReady = false;
  b.xai = undefined;
  // WS host follows gateway_base (tests can stub the model).
  const wsBase = (c.gatewayBase || "https://api.x.ai").trim().replace(/\/+$/, "").replace(/^http/i, "ws");
  let ws: WebSocket;
  try {
    ws = new WebSocket(`${wsBase}/v1/realtime?model=${encodeURIComponent(b.params.model || DEFAULT_MODEL)}`, ["xai-client-secret." + token]);
  } catch (e) {
    b.rec.error = "xAI websocket failed: " + String(e).slice(0, 160);
    saveBridgeIfLive(b);
    return;
  }
  b.xai = ws;
  ws.addEventListener("open", () => {
    b.xaiReady = true;
    xaiSend(b, {
      type: "session.update",
      session: {
        voice: b.params.voice || DEFAULT_VOICE,
        instructions: buildInstructions(b.dir, b.missionId, b.params),
        turn_detection: { type: "server_vad" },
        tools: toolDefs(b),
      },
    });
    for (const chunk of b.queuedIn.splice(0, 300)) xaiSend(b, { type: "input_audio_buffer.append", audio: chunk });
    // The agent speaks FIRST (greeting on inbound, opener on outbound) instead of
    // waiting for the caller to finish a turn — this was the bulk of the 12-20 s
    // dead air before the first spoken word. The opener may only fire once the
    // session exists: sent alongside session.update it used to be dropped
    // silently and the agent stayed mute until the caller spoke (or the 15 s
    // silence nudge). Fallback timer keeps odd builds working.
    b.sessionReady = false;
    b.openerPending = true;
    b.fireOpener = () => {
      if (!b.openerPending || !b.streamSid) return;
      b.openerPending = false;
      b.lastFlowAt = Date.now();
      xaiSend(b, { type: "response.create" });
    };
    setTimeout(b.fireOpener, 2500);
  });
  ws.addEventListener("message", (ev: MessageEvent) => {
    let m: any;
    try { m = JSON.parse(String(ev.data)); } catch { return; }
    const t = String(m.type || "");
    if (t === "response.output_audio.delta" || t === "response.audio.delta") {
      const audio = String(m.delta || m.audio || "");
      // Voicemail mode: the agent is muted — its scripted replies must not
      // play over the caller's message. The beep is sent by the bridge itself.
      if (audio && b.streamSid && b.twilio && !b.voicemail) {
        b.responseActive = true; // defensive: some builds skip response.created
        b.lastFlowAt = Date.now();
        b.twilio.send(JSON.stringify({ event: "media", streamSid: b.streamSid, media: { payload: pcmToMulawB64(downsample3(b64ToPcm(audio))) } }));
      }
    } else if (t.includes("input_audio_transcription")) {
      const tr = String(m.transcript ?? "");
      if (tr.trim()) {
        addTurn(b, "caller", tr);
        b.lastFlowAt = Date.now();
        b.nudges = 0;
        if (b.voicemail) b.voicemail.text.push(tr.trim());
      }
    } else if (t.includes("output_audio_transcript")) {
      const d = String(m.delta ?? m.text ?? "");
      if (d && !b.voicemail) {
        b.agentBuf = (b.agentBuf + d).slice(-4000);
        b.saveDirty = true;
      }
    } else if (t === "session.created" || t === "session.updated") {
      b.sessionReady = true;
      if (b.fireOpener) b.fireOpener();
    } else if (t === "response.created" || t === "response.started") {
      b.responseActive = true;
    } else if (t === "response.done" || t === "response.completed") {
      if (b.agentBuf.trim()) addTurn(b, "agent", b.agentBuf);
      b.agentBuf = "";
      b.responseActive = false;
      if (b.pendingResponse) {
        b.pendingResponse = null;
        const instr = b.pendingInstructions;
        b.pendingInstructions = undefined;
        xaiSend(b, instr ? { type: "response.create", response: { instructions: instr } } : { type: "response.create" });
      }
    } else if (t === "response.output_item.done" && m.item?.type === "function_call") {
      runTool(b, m.item);
    } else if (t === "error") {
      const d = (m.error && (m.error.message || m.error.code)) || JSON.stringify(m.error || m).slice(0, 200);
      if (/already active|in progress|already in progress/i.test(String(d))) {
        // Race: something (whisper/nudge/tool) asked while a response was live.
        // The model refused — queue our own retry for when it finishes.
        if (!b.pendingResponse) b.pendingResponse = "retry";
        return;
      }
      b.rec.error = String(d).slice(0, 300);
      saveBridge(b, true);
    }
  });
  ws.addEventListener("close", () => {
    if (b.agentBuf.trim()) addTurn(b, "agent", b.agentBuf);
    b.agentBuf = "";
    b.xaiReady = false;
    // Socket died mid-call — re-mint and reconnect; buffered caller audio keeps
    // queueing. Call-end paths remove the bridge first (no dead-call retries).
    // A warm (pre-ringing) session is left dead: pickup re-opens fresh via the
    // media handler if this one never came alive.
    if (!b.warm && bridges.get(b.callSid) === b && b.rec.status === "in-progress") {
      if (b.xaiTries < 3) {
        addTurn(b, "whisper", "(speech model reconnecting…)");
        setTimeout(() => {
          if (bridges.get(b.callSid) === b && !b.xaiReady) openXai(b);
        }, 1500);
      } else if (!b.rec.error) {
        b.rec.error = "Speech model connection failed after " + b.xaiTries + " attempts.";
        saveBridge(b, true);
      }
    }
  });
  ws.addEventListener("error", () => {
    b.rec.error = b.rec.error || "xAI connection error.";
  });
}

/* ---------------- voicemail (take_message) ---------------- */

// 0.32 s of 1 kHz with a short fade — the classic answering-machine beep.
function beepChunks(): string[] {
  const rate = 8000, n = Math.round(rate * 0.32), pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = Math.round(Math.sin((2 * Math.PI * 1000 * i) / rate) * 9000 * Math.min(1, (n - i) / 500));
  const mulaw = Buffer.from(pcmToMulawB64(pcm), "base64");
  const out: string[] = [];
  for (let off = 0; off < mulaw.length; off += 160) out.push(mulaw.subarray(off, off + 160).toString("base64"));
  return out;
}

function wavFromMulaw(chunks: string[]): Buffer | null {
  let n = 0;
  for (const c of chunks) n += Math.floor(c.length * 3 / 4);
  if (n < 2000) return null; // < 0.25 s — nothing usable
  const pcm = new Int16Array(n);
  let off = 0;
  for (const c of chunks) {
    const d = mulawToPcm(c);
    pcm.set(d, off);
    off += d.length;
  }
  const hdr = Buffer.alloc(44);
  hdr.write("RIFF", 0);
  hdr.writeUInt32LE(36 + pcm.byteLength, 4);
  hdr.write("WAVE", 8);
  hdr.write("fmt ", 12);
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(1, 22);
  hdr.writeUInt32LE(8000, 24);
  hdr.writeUInt32LE(16000, 28);
  hdr.writeUInt16LE(2, 32);
  hdr.writeUInt16LE(16, 34);
  hdr.write("data", 36);
  hdr.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([hdr, Buffer.from(pcm.buffer, 0, pcm.byteLength)]);
}

const VM_MAX_SEC = 90, VM_SILENCE_MS = 2500;

function startVoicemail(b: Bridge, callId: string) {
  b.voicemail = { callId, recording: true, chunks: [], quietMs: 0, speech: false, startedAt: Date.now(), text: [], finalized: false };
  if (b.streamSid) {
    for (const payload of beepChunks())
      try { b.twilio.send(JSON.stringify({ event: "media", streamSid: b.streamSid, media: { payload } })); } catch {}
  }
  addTurn(b, "whisper", "[beep] recording caller message");
}

// Called on every caller media chunk while recording: keeps the audio and
// watches for end-of-message (2.5 s of trailing silence after real speech).
function voicemailFeed(b: Bridge, payload: string): string | null {
  const v = b.voicemail;
  if (!v || !v.recording) return null;
  v.chunks.push(payload);
  const d = mulawToPcm(payload);
  let peak = 0;
  for (let i = 0; i < d.length; i++) { const a = Math.abs(d[i]); if (a > peak) peak = a; }
  if (peak > 900) { v.speech = true; v.quietMs = 0; }
  else if (v.speech) v.quietMs += 20;
  const secs = v.chunks.length / 50;
  if (!v.speech && secs >= VM_MAX_SEC) return "no_speech";
  if (v.speech && (v.quietMs >= VM_SILENCE_MS || secs >= VM_MAX_SEC)) return "done";
  return null;
}

function finishVoicemail(b: Bridge, reason: string) {
  const v = b.voicemail;
  if (!v || v.finalized) return;
  v.finalized = true;
  v.recording = false;
  const secs = Math.round(v.chunks.length / 50);
  const text = v.text.join(" ").replace(/\s+/g, " ").trim().slice(0, 1500);
  const wav = wavFromMulaw(v.chunks);
  b.voicemail = undefined;
  if (wav && v.speech) {
    const file = `voicemail-${b.callSid}.wav`;
    try {
      mkdirSync(DATA_DIR, { recursive: true });
      writeFileSync(join(DATA_DIR, file), wav);
    } catch {}
    b.rec.voicemail = true;
    b.rec.voicemailSec = secs;
    b.rec.voicemailFile = file;
    addTurn(b, "whisper", `[message pour l'utilisateur] ${text || `(audio only, ${secs}s)`}`);
    notify("Phone Agent", `New voicemail from ${b.rec.from ?? "unknown"}${text ? ": " + text.slice(0, 140) : ` (${secs}s audio).`}`);
    saveBridge(b, true);
  } else {
    addTurn(b, "whisper", "[no message recorded]");
    saveBridge(b, true);
  }
  console.log(`[phone-agent] voicemail ${b.callSid}: ${reason}, ${secs}s, speech=${v.speech}`);
  if (v.callId && b.xaiReady && wav && v.speech)
    toolOutput(b, v.callId, "The message was recorded" + (text ? ": " + text.slice(0, 600) : ` (${secs}s audio)`) + ". Thank the caller warmly, tell them the user will get the message, say goodbye, then use the hang_up_call tool.");
  else if (v.callId && b.xaiReady)
    toolOutput(b, v.callId, "No message was recorded. Politely wrap up the call and use the hang_up_call tool.");
}

function runTool(b: Bridge, item: any) {
  const name = String(item.name || "");
  console.log(`[phone-agent] tool ${name} ${b.callSid} (call_id=${item.call_id})`);
  let args: any = {};
  try { args = JSON.parse(item.arguments || "{}"); } catch {}
  if (name === "delegate_openbot") {
    const task = String(args.task || "").trim();
    if (!task) {
      toolOutput(b, item.call_id, "No task was provided.");
      return;
    }
    const id = crypto.randomUUID().slice(0, 8);
    writeJsonFile(`delegate-task-${id}.json`, { task });
    spawnWorker(["delegate", id]);
    b.delegations.set(String(item.call_id), { id, tries: 0 });
    addTurn(b, "whisper", `[delegate] ${task}`);
  } else if (name === "start_thread") {
    const topic = String(args.topic || "").trim();
    if (topic) spawnDetachedThread(topic);
    toolOutput(b, item.call_id, topic ? "Thread started in the background; the user can follow it on the dashboard." : "No topic was provided.");
    addTurn(b, "whisper", `[thread] ${topic}`);
  } else if (name === "take_message") {
    if (b.voicemail) {
      toolOutput(b, item.call_id, "Already recording — stay silent until the message ends.");
      return;
    }
    startVoicemail(b, String(item.call_id || ""));
  } else if (name === "hang_up_call") {
    // Guardrail (real case: agent asked the caller's name, then hung up): on an
    // INBOUND call the agent may not end the conversation on its own. Allow it
    // only after a voicemail message was taken, after the caller said goodbye,
    // or if the model insists after being corrected.
    const goodbye =
      /(au revoir|bye|goodbye|bonne journée|bonne soiree|bonne soirée|raccroch\w*|termine (?:l'appel|la communication)|fin de l'appel|je te laisse|je vais (?:te|vous) laisser|ciao|à la revoyure)/i.test(
        (b.rec.transcript || []).filter((t) => t.role === "caller").map((t) => t.text).join(" "),
      );
    if (b.rec.direction === "in" && !b.rec.voicemail && !goodbye && !b.hangupDenied) {
      b.hangupDenied = true;
      addTurn(b, "whisper", "[raccroché refusé : l'appelant décide]");
      console.log(`[phone-agent] inbound hang_up_call refused ${b.callSid} — no goodbye, no message`);
      toolOutput(b, item.call_id, "Refused. Do NOT end an incoming call yourself — the caller decides when it ends. If they only gave their name, ask what they need and help them. End the call ONLY once they say goodbye or right after a voicemail message was taken. Continue the conversation now. IMPORTANT: never tell the caller you cannot hang up — if they clearly asked to end the call, say a warm goodbye and call hang_up_call again (it will go through).");
      return;
    }
    toolOutput(b, item.call_id, "Call ended.");
    setTimeout(() => hangupCall(b.callSid), 1800); // let the goodbye audio flush
  } else {
    toolOutput(b, item.call_id, `Unknown tool: ${name}`);
  }
}

export function closeBridge(callSid: string, reason: string) {
  const b = bridges.get(callSid);
  if (!b) return;
  bridges.delete(callSid);
  if (TERMINAL.has(b.rec.status)) usedStarts.delete(callSid); // terminal call: trust state, free the map
  if (b.timer) clearInterval(b.timer);
  const t = vmTimers.get(callSid);
  if (t) { clearTimeout(t); vmTimers.delete(callSid); }
  if (b.voicemail) finishVoicemail(b, "call ended"); // never lose a message to a hangup
  try { b.xai?.close(); } catch {}
  if (b.warm) {
    // Pre-ringing session closed (no-answer status or stop): nothing recorded.
    console.log(`[phone-agent] warm bridge dropped ${callSid}: ${reason}`);
    return;
  }
  if (b.inert) {
    // Never identified: nothing recorded, nothing to persist.
    console.log(`[phone-agent] inert socket dropped ${callSid}: ${reason}`);
    return;
  }
  b.rec.status = b.rec.status === "in-progress" ? "completed" : b.rec.status;
  saveBridge(b, true);
  console.log(`[phone-agent] bridge closed ${callSid}: ${reason}`);
}

function startBridgeTimers(b: Bridge) {
  b.timer = setInterval(() => {
    pollDelegations(b);
    if (Date.now() - b.startedAt > MAX_CALL_SEC * 1000) {
      b.rec.error = "Hard time limit reached.";
      hangupCall(b.callSid);
      return;
    }
    // Lead the call: if BOTH sides have been quiet for 9 s (after the setup
    // window), the agent takes the initiative and re-engages. Capped at 3
    // consecutive prompts so a dead line never turns into a loop.
    if (
      b.xaiReady && !b.voicemail && !b.responseActive && b.nudges < 3 && b.streamSid &&
      Date.now() - b.startedAt > 15000 && Date.now() - b.lastFlowAt > 9000
    ) {
      b.nudges++;
      b.lastFlowAt = Date.now();
      addTurn(b, "whisper", "[relance après silence]");
      saveBridge(b);
      console.log(`[phone-agent] silence nudge ${b.callSid} (#${b.nudges})`);
      requestResponse(
        b,
        "nudge",
        "The line has been quiet for a while. Re-engage the caller BRIEFLY with something NEW — a different question or a short useful update. NEVER repeat a sentence you already said. Speak the caller's language.",
      );
    }
  }, 2000);
}

// Pre-open the speech session while the phone still rings: the token mint
// (prewarmToken), the xAI websocket handshake and session.update all complete
// before pickup, so the first spoken word lands ~2-4 s sooner. The bridge sits
// in `bridges` with no media socket; the socket open (or the "start" event)
// adopts it. Fire-and-forget — never delay the TwiML webhook response.
export function prewarmCall(callSid: string, dir: "in" | "out", missionId?: string) {
  if (!callSid || callSid === "unknown" || bridges.has(callSid)) return;
  const prev = loadDetail(callSid);
  // Only a signature-verified webhook record may warm a session.
  if (!prev || TERMINAL.has(prev.status)) return;
  const mId = missionId ?? prev.missionId;
  const b: Bridge = {
    twilio: undefined,
    streamSid: "",
    callSid,
    dir,
    missionId: mId,
    params: missionParams(mId),
    xaiReady: false,
    xaiTries: 0,
    queuedIn: [],
    rec: prev,
    agentBuf: "",
    saveDirty: false,
    delegations: new Map(),
    startedAt: Date.now(),
    timer: null,
    responseActive: false,
    pendingResponse: null,
    lastFlowAt: Date.now(),
    nudges: 0,
    hangupDenied: false,
    warm: true,
  };
  bridges.set(callSid, b);
  prewarmToken(callSid).then(() => {
    if (bridges.get(callSid) === b && !b.twilio && !b.xaiReady) openXai(b);
  });
}

export function handleTwilioSocket(ws: any, params: URLSearchParams) {
  const callSid = params.get("call") || "unknown";
  const dir = params.get("dir") === "in" ? "in" : "out";
  // Queryless upgrade (edge builds strip the wss query): stay INERT until "start".
  const inert = callSid === "unknown";
  if (!inert) {
    // A bridge pre-warmed during ringing is adopted, not rebuilt — skipping the
    // post-pickup session setup is the whole point of prewarmCall.
    const warm = bridges.get(callSid);
    if (warm && !warm.twilio) {
      warm.twilio = ws;
      warm.warm = false;
      warm.xaiTries = 0;
      warm.queryT = params.get("t") || undefined;
      warm.startedAt = Date.now(); // ringing time must not count as call time
      warm.lastFlowAt = Date.now();
      warm.rec.answered = true;
      warm.saveDirty = true;
      if (!warm.timer) startBridgeTimers(warm);
      saveBridge(warm, true);
      console.log(`[phone-agent] warm bridge adopted ${callSid}`);
      return;
    }
  }
  const prev = inert ? null : loadDetail(callSid);
  // The outbound webhook already bound callSid → mission; fall back to it.
  const missionId = params.get("mission") || prev?.missionId || undefined;
  const b: Bridge = {
    twilio: ws,
    streamSid: "",
    callSid,
    dir,
    missionId,
    params: missionParams(missionId),
    xaiReady: false,
    xaiTries: 0,
    queuedIn: [],
    rec:
      prev ??
      ({
        callSid,
        direction: dir,
        to: dir === "out" ? missionOf(missionId)?.to || params.get("to") || undefined : params.get("to") || undefined,
        from: dir === "in" ? params.get("from") || undefined : undefined,
        status: "in-progress",
        startedAt: new Date().toISOString(),
        missionId,
        transcript: [],
      } as CallRec),
    agentBuf: "",
    saveDirty: true,
    delegations: new Map(),
    startedAt: Date.now(),
    timer: null,
    responseActive: false,
    pendingResponse: null,
    lastFlowAt: Date.now(),
    nudges: 0,
    hangupDenied: false,
    inert,
    queryT: params.get("t") || undefined,
  };
  if (inert) {
    bridges.set(callSid, b);
    console.log("[phone-agent] unidentified media socket, waiting for start");
    return;
  }
  b.rec.status = "in-progress";
  b.rec.answered = true;
  bridges.set(callSid, b);
  startBridgeTimers(b);
  saveBridge(b, true);
  // Session open moved to the authenticated "start": an upgrade alone creates
  // nothing (the warm path pre-opened it at webhook time instead).
  console.log(`[phone-agent] bridge open ${callSid} dir=${dir} mission=${missionId ?? "-"}`);
}

export function onTwilioMessage(ws: any, raw: string | Buffer) {
  let m: any;
  try { m = JSON.parse(String(raw)); } catch { return; }
  const ev = String(m.event || "");
  if (ev === "start") {
    const mp = m.start?.customParameters ?? {};
    const callSid = String(m.start?.callSid || mp.callSid || "unknown");
    let b = bridges.get(callSid);
    // One-use, call-bound media token: it rides the TwiML <Parameter name="t">,
    // so even query-stripped upgrades carry it in the start event. Missing,
    // used or foreign tokens refuse the stream before anything binds or mints.
    const provided = String(mp.t ?? b?.queryT ?? "");
    if (!callSid || callSid === "unknown" || usedStarts.has(callSid) || provided !== mediaToken(callSid)) {
      console.log(`[phone-agent] media start for ${callSid || "unknown"}: missing/used/foreign media token — refusing`);
      try { ws.close(1008, "unauthenticated stream"); } catch {}
      return;
    }
    if (b && b.twilio && b.twilio !== ws) {
      // A live call already streams on another socket: a second start can only
      // be a replay trying to hijack or close it.
      console.log(`[phone-agent] media start for ${callSid}: call already streaming — refusing replay`);
      try { ws.close(1008, "call already streaming"); } catch {}
      return;
    }
    if (b && !b.twilio) {
      // Warm bridge (pre-opened during ringing) reaching "start" without a
      // socket open: bind this socket and restart the clocks at pickup.
      b.twilio = ws;
      if (ws.data) ws.data.callSid = callSid;
      b.warm = false;
      b.xaiTries = 0;
      b.startedAt = Date.now();
      b.lastFlowAt = Date.now();
      b.rec.answered = true;
      if (!b.timer) startBridgeTimers(b);
      b.saveDirty = true;
      saveBridge(b, true);
      console.log(`[phone-agent] warm bridge adopted at start ${callSid}`);
    }
    if (!b) {
      // Query was stripped: adopt the "unknown" bridge, re-key to the real callSid.
      const altKey = ws.data?.callSid && bridges.has(ws.data.callSid) ? ws.data.callSid : "unknown";
      b = bridges.get(altKey);
      if (!b) return;
      bridges.delete(altKey);
      b.callSid = callSid;
      b.rec.callSid = callSid;
      // Bind the bridge to THIS socket: media must flow over the live one.
      b.twilio = ws;
      if (ws.data) ws.data.callSid = callSid;
      if (b.rec.missionId === undefined && mp.mission) b.missionId = String(mp.mission);
      // The /voice or /outbound webhook pre-created the disk record — it is
      // authoritative for binding: a queryless upgrade defaults dir="out" and
      // used to mislabel every incoming call as outgoing in the call log.
      // The record is ONLY created by a signature-verified webhook, so its
      // presence is the trust anchor for queryless starts: no record (or a
      // finished call) means this "start" was not preceded by a real, verified
      // webhook — refuse rather than mint an xAI session for a stranger.
      const prevDisk = loadDetail(callSid);
      if (!prevDisk || TERMINAL.has(prevDisk.status) || prevDisk.ended) {
        console.log(`[phone-agent] media start for ${callSid}: no verified webhook record — refusing`);
        try { ws.close(1008, "no verified webhook record"); } catch {}
        return;
      }
      if (prevDisk) {
        b.rec.direction = prevDisk.direction;
        b.dir = prevDisk.direction;
        if (!b.rec.missionId && prevDisk.missionId) b.rec.missionId = prevDisk.missionId;
        if (!b.rec.to && prevDisk.to) b.rec.to = prevDisk.to;
        if (!b.rec.from && prevDisk.from) b.rec.from = prevDisk.from;
        if (prevDisk.startedAt) b.rec.startedAt = prevDisk.startedAt;
      }
      b.missionId = b.missionId || b.rec.missionId;
      bridges.set(callSid, b);
      b.saveDirty = true;
      dropCallRecords(altKey);
      if (b.inert) {
        // Unidentified socket proven to carry a real call: activate it.
        b.inert = false;
        b.rec.answered = true; // media connected — the status webhook refines this later
        startBridgeTimers(b);
      }
      saveBridge(b, true);
      console.log(`[phone-agent] bridge re-keyed to ${callSid} (was "${altKey}")`);
    }
    usedStarts.set(callSid, Date.now());
    if (usedStarts.size > 2000) for (const [k, at] of usedStarts) if (Date.now() - at > 12 * 3600_000) usedStarts.delete(k);
    if (!b.xai) openXai(b); // pre-opened on the warm path; mint/consume happens here otherwise
    b.streamSid = String(m.start?.streamSid || "");
    // The disk record is authoritative: a start cannot re-label the call's
    // direction or bolt a foreign mission onto it.
    if (b.rec.direction === "out" && !b.missionId && mp.mission) b.missionId = String(mp.mission);
    if (b.rec.direction === "out" && !b.rec.missionId && b.missionId) b.rec.missionId = b.missionId;
    if (!b.rec.from && mp.from) b.rec.from = String(mp.from);
    if (!b.rec.to && mp.to) b.rec.to = String(mp.to);
    b.saveDirty = true;
    // First word: the greeting/opener fires as soon as BOTH the session exists
    // and a stream can carry it — whichever lands last.
    if (b.sessionReady) b.fireOpener?.();
    else if (b.openerPending) setTimeout(() => b.fireOpener?.(), 2500);
  } else if (ev === "media") {
    const b = bridges.get(ws.data?.callSid);
    if (!b) return;
    const payload = String(m.media?.payload || "");
    if (!payload) return;
    const v = b.voicemail;
    if (v && !v.recording && !v.finalized) {
      // Grace window before finalize: resume ONLY on real speech — resuming on
      // the line's silence would loop the end-of-message detection forever.
      const d = mulawToPcm(payload);
      let peak = 0;
      for (let i = 0; i < d.length; i++) { const a = Math.abs(d[i]); if (a > peak) peak = a; }
      if (peak > 900) {
        v.recording = true;
        const t = vmTimers.get(b.callSid);
        if (t) { clearTimeout(t); vmTimers.delete(b.callSid); }
      }
    }
    if (!b.xaiReady) {
      // No live session: buffer caller audio so nothing is lost.
      b.queuedIn.push(payload);
      if (b.queuedIn.length > 300) b.queuedIn.shift();
      return;
    }
    xaiSend(b, { type: "input_audio_buffer.append", audio: pcmToB64(upsample3(mulawToPcm(payload))) });
    // Speech tracking drives the silence watchdog: peak energy on the raw mulaw.
    if (!b.voicemail) {
      const d0 = mulawToPcm(payload);
      let peak0 = 0;
      for (let i = 0; i < d0.length; i++) { const a = Math.abs(d0[i]); if (a > peak0) peak0 = a; }
      if (peak0 > 900) {
        b.lastFlowAt = Date.now();
        b.nudges = 0;
      }
    }
    if (b.voicemail?.recording) {
      const r = voicemailFeed(b, payload);
      if (r) {
        b.voicemail.recording = false; // grace window: trailing transcripts land, new speech resumes
        vmTimers.set(b.callSid, setTimeout(() => { vmTimers.delete(b.callSid); finishVoicemail(b, r === "done" ? "silence" : r); }, 1200));
      }
    }
  } else if (ev === "stop") {
    const callSid = ws.data?.callSid;
    if (callSid) closeBridge(callSid, "stream stop");
  }
}

