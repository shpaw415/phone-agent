// phone-agent core — config, store, audio, provider REST, webhook and spawn helpers.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createHmac } from "node:crypto";

const RAW_ID = process.env.OPEN_BOT_PLUGIN_ID || "";
export const PLUGIN_ID = RAW_ID && RAW_ID !== "server" ? RAW_ID : "phone-agent";
export const PORT = Number(process.env.OPEN_BOT_PAGE_PORT ?? 4761);
export const DATA_DIR = join(homedir(), ".open-bot", "pages-data", PLUGIN_ID);
const CFG_FILE = join(homedir(), ".config", "open-bot", `plugin-${PLUGIN_ID}.json`);
export const MAX_CALL_SEC = 30 * 60;
// Voice/model are PER MISSION, not settings.
export const DEFAULT_MODEL = "grok-voice-latest";
export const DEFAULT_VOICE = "eve";

type Cfg = { settings?: Record<string, string>; vault?: Record<string, string> };
export function loadConfig(): Cfg {
  try {
    return JSON.parse(readFileSync(CFG_FILE, "utf8")) as Cfg;
  } catch {
    return {};
  }
}
const cleanKey = (v: unknown): string => String(v ?? "").replace(/\s+/g, "");

function keyFromVaultEntry(entry: unknown): string {
  let s = typeof entry === "object" && entry ? (entry as Record<string, unknown>).apiKey ?? (entry as any).key ?? (entry as any).token ?? "" : String(entry ?? "");
  s = cleanKey(s);
  if (s.startsWith("{")) {
    try {
      const o = JSON.parse(s) as Record<string, unknown>;
      return cleanKey(o.apiKey ?? o.key ?? o.token ?? "");
    } catch {
      return "";
    }
  }
  return s;
}

function swSpaceOf(set: Record<string, string>): string {
  return (set.signalwire_space || "").trim().replace(/^https?:\/\//i, "").replace(/\.signalwire\.com.*$/i, "").replace(/\/+$/, "");
}

// Transport config; SignalWire mirrors Twilio's REST + webhooks.
export function telConf(set: Record<string, string>, val: Record<string, string>) {
  const provider = (set.phone_provider || "twilio").trim() === "signalwire" ? "signalwire" : "twilio";
  const pick = (a: string, b: string) => cleanKey(a) || cleanKey(b);
  if (provider === "signalwire") {
    const space = swSpaceOf(set);
    return {
      provider,
      sid: pick(set.signalwire_project, val["phone-agent-signalwire-project"]),
      token: pick(set.signalwire_token, val["phone-agent-signalwire-token"]),
      phone: pick(set.signalwire_phone, val["phone-agent-signalwire-phone"]).replace(/\s+/g, ""),
      base: (set.signalwire_base || (space ? `https://${space}.signalwire.com/api/laml` : "")).trim().replace(/\/+$/, ""),
      signingKey: pick(set.signalwire_signing_key, val["phone-agent-signalwire-signing-key"]),
      space,
    };
  }
  return {
    provider,
    sid: pick(set.twilio_account_sid, val["phone-agent-twilio-sid"]),
    token: pick(set.twilio_auth_token, val["phone-agent-twilio-token"]),
    phone: pick(set.twilio_phone, val["phone-agent-twilio-phone"]).replace(/\s+/g, ""),
    base: "",
    signingKey: "",
    space: "",
  };
}

export function conf() {
  const { settings: s, vault: v } = loadConfig();
  const set = s ?? {};
  const val = v ?? {};
  const t = telConf(set, val);
  const tel = t.provider === "signalwire" ? t : { ...t, base: (set.twilio_base || "https://api.twilio.com").trim().replace(/\/+$/, "") };
  const space = swSpaceOf(set);
  return {
    instructions: (set.instructions || "").trim(),
    capabilities: (set.capabilities || "").trim(),
    delegate_agent: (set.delegate_agent || "").trim(),
    delegate_timeout: Math.min(600, Math.max(30, Number(set.delegate_timeout ?? 240) || 240)),
    publicBase: (set.public_base || "").trim().replace(/\/+$/, ""),
    gatewayBase: (set.gateway_base || "").trim().replace(/\/+$/, ""),
    autoAnswer: (set.auto_answer ?? "true") === "true",
    // Signatures on by default (fail closed): a forged webhook could mint media tokens.
    verify: (set.twilio_verify ?? "true") === "true",
    swVerify: (set.signalwire_verify ?? "true") === "true",
    phoneProvider: tel.provider,
    tel,
    swSpace: space,
    swBase: (set.signalwire_base || (space ? `https://${space}.signalwire.com/api/laml` : "")).trim().replace(/\/+$/, ""),
    xaiKey: cleanKey(set.xai_api_key) || cleanKey(val["xai-api-key"]) || keyFromVaultEntry(val["xai"]),
  };
}

export function json(res: unknown, status = 200): Response {
  return new Response(JSON.stringify(res), { status, headers: { "content-type": "application/json" } });
}

/* ---------------- store ---------------- */

export type Turn = { role: "agent" | "caller" | "whisper"; text: string; ts: string };
export type CallRec = {
  callSid: string;
  direction: "in" | "out";
  from?: string;
  to?: string;
  status: string; // ringing|in-progress|completed|busy|failed|no-answer|canceled
  missionId?: string;
  startedAt: string;
  endedAt?: string;
  durationSec?: number;
  answered?: boolean;
  error?: string;
  voicemail?: boolean; // a message was taken for the user
  voicemailSec?: number;
  voicemailFile?: string; // wav/mp3 saved in DATA_DIR
  ended?: boolean; // ended locally (e.g. by the hangup tool) before the provider status lands
  endedBy?: string;
  transcript?: Turn[];
};
export type MissionParams = { model?: string; voice?: string; instructions?: string; capabilities?: string };
export type Mission = {
  id: string;
  to: string;
  mission: string;
  params?: MissionParams;
  status: string;
  callSid?: string;
  createdAt: string;
  endedAt?: string;
  report?: string;
};

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(join(DATA_DIR, file), "utf8")) as T;
  } catch {
    return fallback;
  }
}
export function writeJsonFile(file: string, data: unknown) {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(join(DATA_DIR, file), JSON.stringify(data, null, 1));
  } catch {}
}
export const loadCalls = () => readJson<CallRec[]>("calls.json", []);
const saveCalls = (list: CallRec[]) => writeJsonFile("calls.json", list.slice(-500));
export const loadMissions = () => readJson<Mission[]>("missions.json", []);
const saveMissions = (list: Mission[]) => writeJsonFile("missions.json", list.slice(-500));
export const detailFile = (sid: string) => `call-${sid}.json`;
export const loadDetail = (sid: string) => readJson<CallRec | null>(detailFile(sid), null);
export const saveDetail = (rec: CallRec) => writeJsonFile(detailFile(rec.callSid), rec);
export function upsertSummary(rec: CallRec) {
  const list = loadCalls();
  const i = list.findIndex((c) => c.callSid === rec.callSid);
  const brief: CallRec = { ...rec };
  delete brief.transcript;
  if (i >= 0) list[i] = brief;
  else list.push(brief);
  saveCalls(list);
}
export function dropCallRecords(callSid: string) {
  try {
    saveCalls(loadCalls().filter((c) => c.callSid !== callSid));
    require("node:fs").rmSync(join(DATA_DIR, detailFile(callSid)), { force: true });
  } catch {}
}

/* ---------------- audio: mulaw 8k <-> pcm16 24k ---------------- */

const ULAW_DECODE = new Int16Array(256);
for (let i = 0; i < 256; i++) {
  const u = ~i & 0xff;
  let t = ((u & 0x0f) << 3) + 0x84;
  t <<= (u & 0x70) >> 4;
  ULAW_DECODE[i] = (u & 0x80 ? 0x84 - t : t - 0x84) as number;
}
export function mulawToPcm(b64: string): Int16Array {
  const bin = Buffer.from(b64, "base64");
  const out = new Int16Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = ULAW_DECODE[bin[i]];
  return out;
}
export function pcmToMulawB64(pcm: Int16Array): string {
  const BIAS = 0x84, CLIP = 32635;
  const out = Buffer.alloc(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    let x = pcm[i];
    const sign = x < 0 ? 0x80 : 0x00;
    if (sign) x = -x;
    if (x > CLIP) x = CLIP;
    x += BIAS;
    let exponent = 7, expMask = 0x4000;
    while (exponent > 0 && (x & expMask) === 0) { exponent--; expMask >>= 1; }
    out[i] = ~(sign | (exponent << 4) | ((x >> (exponent + 3)) & 0x0f)) & 0xff;
  }
  return out.toString("base64");
}
export function upsample3(a: Int16Array): Int16Array {
  const out = new Int16Array(a.length * 3);
  for (let i = 0; i < a.length; i++) {
    const cur = a[i], next = i + 1 < a.length ? a[i + 1] : cur;
    out[i * 3] = cur;
    out[i * 3 + 1] = Math.round((2 * cur + next) / 3);
    out[i * 3 + 2] = Math.round((cur + 2 * next) / 3);
  }
  return out;
}
export function downsample3(a: Int16Array): Int16Array {
  const n = Math.floor(a.length / 3);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = a[i * 3 + 1];
  return out;
}
export function pcmToB64(pcm: Int16Array): string {
  return Buffer.from(pcm.buffer, 0, pcm.byteLength).toString("base64");
}
export function b64ToPcm(b64: string): Int16Array {
  const buf = Buffer.from(b64, "base64");
  const out = new Int16Array(buf.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(i * 2);
  return out;
}

/* ---------------- provider REST + webhooks ---------------- */

export async function telApi(path: string, params: Record<string, string> | null): Promise<{ status: number; json: any }> {
  const t = conf().tel;
  if (!t.sid || !t.token)
    return { status: 0, json: { message: (t.provider === "signalwire" ? "SignalWire" : "Twilio") + " credentials missing" } };
  let res: Response;
  try {
    res = await fetch(`${t.base}/2010-04-01/Accounts/${t.sid}${path}`, {
      method: "POST",
      headers: {
        Authorization: "Basic " + Buffer.from(`${t.sid}:${t.token}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params ? new URLSearchParams(params).toString() : undefined,
    });
  } catch (e) {
    return { status: 0, json: { message: String(e).slice(0, 160) } };
  }
  const text = await res.text();
  let json: any = text;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json };
}
export function hangupCall(callSid: string): Promise<{ status: number; json: any }> {
  return telApi(`/Calls/${encodeURIComponent(callSid)}.json`, { Status: "completed" });
}

// Webhook signature: HMAC-SHA1 over rebuilt public URL + sorted params,
// verified against the URL-PATH provider's OWN credentials — per-mission
// provider overrides (--phone-provider) send cross-provider webhooks that
// must verify, never against the active provider's key.
export function hookSigned(req: Request, params: Record<string, string>, provider: "twilio" | "signalwire"): boolean {
  const { settings: s, vault: v } = loadConfig();
  const set = s ?? {}, val = v ?? {};
  const t = telConf({ ...set, phone_provider: provider }, val);
  const sig = req.headers.get(provider === "signalwire" ? "x-signalwire-signature" : "x-twilio-signature") || "";
  const key = provider === "signalwire" ? t.signingKey : t.token;
  if (!sig || !key) return false;
  const publicBase = String(set.public_base ?? "").trim().replace(/\/+$/, "");
  if (!publicBase) return false;
  const url = new URL(req.url);
  const idx = url.pathname.indexOf(`/${PLUGIN_ID}/`);
  const pluginPath = (idx >= 0 ? url.pathname.slice(idx + PLUGIN_ID.length + 1) : url.pathname).replace(/^\/+/, "");
  const full = publicBase + "/" + pluginPath + (url.search || "");
  const data = Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], full);
  return sig === createHmac("sha1", key).update(data).digest("base64");
}

export async function formParams(req: Request): Promise<Record<string, string>> {
  try {
    const out: Record<string, string> = {};
    new URLSearchParams(await req.text()).forEach((v, k) => (out[k] = v));
    return out;
  } catch {
    return {};
  }
}
export function twiml(body: string): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`, {
    headers: { "content-type": "text/xml; charset=utf-8" },
  });
}
export function xmlAttr(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function mediaSecret(): string {
  const c = conf();
  return c.xaiKey || c.tel.token || c.tel.signingKey || "";
}
export function mediaToken(call: string, _dir?: string, _mission?: string): string {
  const s = mediaSecret();
  if (!s) return "";
  // Call-bound only: dir/mission binding comes from the trusted disk record,
  // and the FULL digest rides as a <Parameter> so it survives query-stripping
  // edges (the upgrade-query copy stays for direct probes).
  return createHmac("sha256", s).update(String(call)).digest("hex");
}
export function streamUrl(extra: Record<string, string>): string {
  const c = conf();
  const t = mediaToken(extra.call || "", extra.dir || "", extra.mission || "");
  if (t) extra = { ...extra, t };
  // Secured endpoint: reuse the supervisor's stored ?secret= (providers can't send headers).
  const secret = endpointSecret();
  if (secret) extra = { ...extra, secret };
  return c.publicBase.replace(/^https/i, "wss") + "/media?" + new URLSearchParams(extra).toString();
}
let endpointSecretCache: { at: number; secret: string } | null = null;
function endpointSecret(): string {
  if (endpointSecretCache && Date.now() - endpointSecretCache.at < 60_000) return endpointSecretCache.secret;
  let secret = "";
  try {
    const voiceUrl = String(readTunnelState()?.wiring?.voiceUrl || "");
    if (voiceUrl.includes("secret=")) secret = new URL(voiceUrl).searchParams.get("secret") || "";
  } catch {}
  endpointSecretCache = { at: Date.now(), secret };
  return secret;
}
export function readTunnelState(): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(join(DATA_DIR, "tunnel.json"), "utf8"));
  } catch {
    return null;
  }
}

/* ---------------- worker + CLI spawn ---------------- */

export function binCmd(name: string): string[] {
  return [`/usr/local/bin/ob-plugin-${PLUGIN_ID}-${name}`];
}
export function spawnWorker(args: string[]) {
  try {
    Bun.spawn(["setsid", ...binCmd("mission-worker"), ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  } catch {}
}
export function spawnDetachedThread(topic: string) {
  const id = crypto.randomUUID().slice(0, 8);
  writeJsonFile(`thread-task-${id}.json`, { topic });
  spawnWorker(["thread", id]);
}
export async function runCli(name: "call" | "hangup", args: string[]): Promise<any> {
  try {
    const cmd = [...binCmd(name), ...args];
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    const out = await new Response(proc.stdout).text();
    try {
      return JSON.parse(out);
    } catch {
      return { ok: false, error: "cli_output", hint: out.slice(0, 300) };
    }
  } catch (e) {
    return { ok: false, error: "spawn", hint: String(e).slice(0, 200) };
  }
}

/* ---------------- call finalization (status callback) ---------------- */

export const TERMINAL = new Set(["completed", "busy", "failed", "no-answer", "canceled"]);
const pendingMission = (m: Mission) => ["queued", "ringing", "in-progress"].includes(m.status);

function settleMission(m: Mission, call: Pick<CallRec, "callSid" | "status" | "endedAt" | "transcript">): boolean {
  if (!pendingMission(m) || (m.callSid && m.callSid !== call.callSid)) return false;
  m.callSid = call.callSid;
  m.status = call.status === "completed" ? "done" : call.status === "no-answer" || call.status === "busy" ? "no_answer" : call.status;
  m.endedAt ||= call.endedAt || new Date().toISOString();
  const hasTranscript = call.transcript?.some((turn) => turn.role !== "whisper" && turn.text.trim());
  m.report ||= `Call ended (${call.status}). Delivery ${call.status === "completed" ? "unknown: the call status does not confirm delivery." : "not verified."}` +
    (hasTranscript ? " See the call transcript for what was said." : " No call transcript is available.");
  return true;
}

export function reconcileMissions(): Mission[] {
  const missions = loadMissions();
  if (!missions.some(pendingMission)) return missions;
  // Terminal status alone proves the call is over: a stream close marks an
  // outbound call "completed" without endedAt when the provider status
  // callback is lost (stale tunnel, rejected signature, restart mid-call).
  const calls = loadCalls().filter((c) => c.direction === "out" && TERMINAL.has(c.status));
  let changed = false;
  for (const m of missions.filter(pendingMission)) {
    const call = calls.find((c) => (m.callSid ? c.callSid === m.callSid : c.missionId === m.id) && (!c.missionId || c.missionId === m.id));
    if (!call) continue;
    if (!settleMission(m, { ...call, transcript: loadDetail(call.callSid)?.transcript })) continue;
    changed = true;
    if (!call.endedAt) {
      // Backfill an end time so the reconciled call shows in the history
      // (the dashboard lists only calls carrying endedAt) instead of nowhere.
      const rec = loadDetail(call.callSid) ?? { ...call, transcript: [] };
      rec.endedAt ||= m.endedAt;
      saveDetail(rec);
      upsertSummary(rec);
    }
  }
  if (changed) saveMissions(missions);
  return missions;
}

export function finalizeFromStatus(callSid: string, callStatus: string, duration: number, missionId?: string) {
  if (!callSid || !callStatus) return;
  const terminal = TERMINAL.has(callStatus);
  const brief = loadCalls().find((c) => c.callSid === callSid);
  const detail = loadDetail(callSid) ?? (brief ? { ...brief, transcript: [] } : null);
  if (detail && (terminal || !detail.endedAt)) {
    detail.status = detail.endedAt && TERMINAL.has(detail.status) ? detail.status : callStatus;
    if (missionId && !detail.missionId && detail.direction === "out") detail.missionId = missionId;
    if (terminal) {
      detail.endedAt ||= new Date().toISOString();
      if (Number.isFinite(duration) && duration >= 0) detail.durationSec = duration;
      detail.answered = detail.status === "completed" || detail.answered === true;
      saveDetail(detail);
    }
    upsertSummary(detail);
  }
  if (!terminal || detail?.direction === "in") return;
  const missions = loadMissions();
  const linkedId = detail?.missionId || missionId;
  const m = linkedId ? missions.find((x) => x.id === linkedId) : missions.find((x) => x.callSid === callSid);
  if (!m || !settleMission(m, detail ?? { callSid, status: callStatus })) return;
  saveMissions(missions);
  return m.report;
}
export function notify(title: string, body: string) {
  try {
    Bun.spawn(["ob-plugin", "notify", PLUGIN_ID, title, body], { stdout: "ignore", stderr: "ignore" });
  } catch {}
}
