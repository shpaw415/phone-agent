#!/usr/bin/env bun
/**
 * phone-agent — `ob-plugin-phone-agent-call`
 * Places a phone call with a mission for the speech-to-speech agent.
 *
 * Usage:
 *   ob-plugin-phone-agent-call --to "+18195550123" --mission "Call X. Order delivery for 6 PM."
 * Options:
 *   --to <E164>            required, + and country code
 *   --mission <text>       required, self-contained instructions in the callee's language
 *   --voice <name>         per-mission agent voice        (default: eve)
 *   --model <name>         per-mission realtime model      (default: grok-voice-latest)
 *   --instructions <text>  full prompt override for the call (default: the default-prompt setting)
 *   --capabilities <text>  desktop capabilities told to the agent (default: built-in)
 *   --from <E164>          override of the provider caller number (default: active provider's number)
 *   --phone-provider <p>   twilio | signalwire             (default: phone_provider setting)
 *   --timeout <sec>        ring timeout before no-answer   (default: 45)
 *
 * Every call parameter rides the mission record; the settings only configure
 * the incoming-call behaviour (auto-answer + default prompt).
 * Prints JSON: {ok, missionId, callSid, provider, params} or {ok:false, error, hint}.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const ID = "phone-agent";
const CFG_FILE = join(homedir(), ".config", "open-bot", `plugin-${ID}.json`);
const DATA_DIR = join(homedir(), ".open-bot", "pages-data", ID);

type Cfg = { settings?: Record<string, string>; vault?: Record<string, string> };
function cfg(): Cfg {
  try {
    return JSON.parse(readFileSync(CFG_FILE, "utf8")) as Cfg;
  } catch {
    return {};
  }
}
const clean = (v: unknown) => String(v ?? "").replace(/\s+/g, "");
const config = cfg();
const s = config.settings ?? {};
const v = config.vault ?? {};

function fail(error: string, hint: string, extra: Record<string, unknown> = {}): never {
  console.log(JSON.stringify({ ok: false, error, hint, ...extra }, null, 1));
  process.exit(1);
}

function arg(name: string): string {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : "";
}

const E164 = /^\+[1-9]\d{7,14}$/;
const oneLine = (v: string) => v.replace(/[\r\n\t]+/g, " ").trim();
const clip = (v: string, n: number) => oneLine(v).slice(0, n);

const to = arg("to").trim();
const mission = arg("mission").trim();
if (!to || !mission) fail("bad_args", 'Usage: ob-plugin-phone-agent-call --to "+18195550123" --mission "..." [--voice eve] [--model m] [--instructions "..."] [--from +1...] [--phone-provider twilio|signalwire] [--timeout 45]');
if (!E164.test(to)) fail("bad_number", "The --to number must be E.164: + and country code, e.g. +18195550123.");

/* ---- per-mission call parameters (CLI > defaults; never stale settings) ---- */
const model = clip(arg("model"), 64);
const voice = clip(arg("voice"), 64);
const instructions = arg("instructions").trim().slice(0, 4000) || (s.instructions || "").trim();
const capabilities = arg("capabilities").trim().slice(0, 2000);
const params: Record<string, string> = {};
if (model) params.model = model;
if (voice) params.voice = voice;
if (instructions) params.instructions = instructions;
if (capabilities) params.capabilities = capabilities;

/* ---- telephony transport for THIS call ---- */
const PROVIDER = (arg("phone-provider") || s.phone_provider || "twilio").trim().toLowerCase() === "signalwire" ? "signalwire" : "twilio";
if (arg("phone-provider") && !/^(twilio|signalwire)$/.test(arg("phone-provider").trim().toLowerCase()))
  fail("bad_provider", "--phone-provider must be twilio or signalwire.");
const PNAME = PROVIDER === "signalwire" ? "SignalWire" : "Twilio";

const twilioSid = clean(s.twilio_account_sid) || clean(v["phone-agent-twilio-sid"]);
const twilioToken = clean(s.twilio_auth_token) || clean(v["phone-agent-twilio-token"]);
const twilioPhone = (clean(s.twilio_phone) || clean(v["phone-agent-twilio-phone"])).replace(/\s+/g, "");
const twilioBase = (s.twilio_base || "https://api.twilio.com").trim().replace(/\/+$/, "");

const swSpace = (s.signalwire_space || "")
  .trim()
  .replace(/^https?:\/\//i, "")
  .replace(/\.signalwire\.com.*$/i, "")
  .replace(/\/+$/, "");
const swProject = clean(s.signalwire_project) || clean(v["phone-agent-signalwire-project"]);
const swToken = clean(s.signalwire_token) || clean(v["phone-agent-signalwire-token"]);
const swPhone = (clean(s.signalwire_phone) || clean(v["phone-agent-signalwire-phone"])).replace(/\s+/g, "");
const swBase = (s.signalwire_base || (swSpace ? `https://${swSpace}.signalwire.com/api/laml` : ""))
  .trim()
  .replace(/\/+$/, "");

const tel =
  PROVIDER === "signalwire"
    ? { sid: swProject, token: swToken, phone: swPhone, base: swBase, hook: "signalwire" }
    : { sid: twilioSid, token: twilioToken, phone: twilioPhone, base: twilioBase, hook: "twilio" };

const from = arg("from").trim() || tel.phone;
if (from && !E164.test(from)) fail("bad_number", "The --from number must be E.164: + and country code.");
const timeoutSec = (() => {
  const n = Number(arg("timeout") || 45);
  return Number.isFinite(n) ? Math.min(120, Math.max(10, Math.round(n))) : 45;
})();

if (!tel.sid || !tel.token)
  fail(
    "no_provider_creds",
    PROVIDER === "signalwire"
      ? "SignalWire Project ID/API token missing. Dashboard → Plugins → Phone Agent → Settings, or vault slugs phone-agent-signalwire-project / phone-agent-signalwire-token (signalwire_space must be set too)."
      : "Twilio SID/token missing. Dashboard → Plugins → Phone Agent → Settings, or vault slugs phone-agent-twilio-sid / phone-agent-twilio-token.",
  );
if (!tel.phone)
  fail(
    "no_number",
    PROVIDER === "signalwire"
      ? "No SignalWire phone number configured (settings signalwire_phone or vault slug phone-agent-signalwire-phone)."
      : "No Twilio phone number configured (settings twilio_phone or vault slug phone-agent-twilio-phone).",
  );
if (PROVIDER === "signalwire" && !tel.base)
  fail("no_sw_base", "signalwire_space is not set (the xxx of xxx.signalwire.com) — needed to reach the SignalWire API.");

const publicBase = (s.public_base || "").trim().replace(/\/+$/, "");
if (!publicBase) fail("no_public", "public_base is not set: with public_mode=auto it fills itself within a minute (ob-plugin-phone-agent-tunnel status), or set it by hand to the endpoint URL the provider must call.");

/* The dashboard public endpoint may be secured (?secret= or header) —
 * providers cannot send headers, so the secret rides the webhook URLs. The
 * tunnel supervisor stores the wired voice URL in tunnel.json; reuse its
 * secret when public_base matches that endpoint. */
function endpointSecret(): string {
  try {
    const st = JSON.parse(readFileSync(`${DATA_DIR}/tunnel.json`, "utf8")) as { wiring?: { voiceUrl?: string } };
    const voiceUrl = String(st?.wiring?.voiceUrl || "");
    if (!voiceUrl.includes("secret=")) return "";
    const u = new URL(voiceUrl);
    const sec = u.searchParams.get("secret") || "";
    // Match by base: same origin + path up to the /<provider>/voice suffix.
    const baseOf = (x: string) => {
      const p = new URL(x);
      return (
        p.origin +
        p.pathname
          .replace(/\/twilio\/voice.*$/, "")
          .replace(/\/signalwire\/voice.*$/, "")
          .replace(/\/+$/, "")
      );
    };
    return sec && baseOf(voiceUrl) === publicBase ? sec : "";
  } catch {
    return "";
  }
}
const epSecret = endpointSecret();
const q = (u: string) => u + (epSecret ? (u.includes("?") ? "&" : "?") + "secret=" + encodeURIComponent(epSecret) : "");

/* mission store (same files as the page server) */
type Mission = {
  id: string;
  to: string;
  mission: string;
  params?: Record<string, string>;
  status: string;
  callSid?: string;
  createdAt: string;
  endedAt?: string;
  report?: string;
};
function readMissions(): Mission[] {
  try {
    return JSON.parse(readFileSync(`${DATA_DIR}/missions.json`, "utf8")) as Mission[];
  } catch {
    return [];
  }
}
function saveMissions(list: Mission[]) {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(`${DATA_DIR}/missions.json`, JSON.stringify(list.slice(-500), null, 1));
}

const missionId = crypto.randomUUID().slice(0, 8);
const missions = readMissions();
missions.push({ id: missionId, to, mission, params, status: "queued", createdAt: new Date().toISOString() });
saveMissions(missions);

/* place the call through the chosen provider */
const hookBase = `${publicBase}/${tel.hook}`;
const webhook = q(`${hookBase}/outbound?mission=${encodeURIComponent(missionId)}`);
const restParams = new URLSearchParams({
  To: to,
  From: from,
  Url: webhook,
  Method: "POST",
  StatusCallback: q(`${hookBase}/status?mission=${encodeURIComponent(missionId)}`),
  StatusCallbackMethod: "POST",
  Timeout: String(timeoutSec),
});

let status = 0;
let body = "";
try {
  const res = await fetch(`${tel.base}/2010-04-01/Accounts/${tel.sid}/Calls.json`, {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`${tel.sid}:${tel.token}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: restParams.toString(),
  });
  status = res.status;
  body = await res.text();
} catch (e) {
  fail("network", `Could not reach the ${PNAME} API: ` + String(e).slice(0, 160));
}

let j: any = body;
try {
  j = JSON.parse(body);
} catch {}

if (status < 200 || status >= 300) {
  const list = readMissions();
  const m = list.find((x) => x.id === missionId);
  if (m) {
    m.status = "failed";
    m.endedAt = new Date().toISOString();
    m.report = PNAME + " rejected the call (" + status + "): " + String(j?.message ?? body).slice(0, 300);
    saveMissions(list);
  }
  fail("provider_error", String(j?.message ?? body).slice(0, 300) + " (code " + (j?.code ?? status) + ")", { missionId, provider: PROVIDER });
}

const callSid = String(j?.sid ?? "");
{
  const list = readMissions();
  const m = list.find((x) => x.id === missionId);
  if (m) {
    m.callSid = callSid;
    m.status = "ringing";
    saveMissions(list);
  }
}

console.log(JSON.stringify({ ok: true, missionId, callSid, to, from, status: "queued", provider: PROVIDER, params }, null, 1));
