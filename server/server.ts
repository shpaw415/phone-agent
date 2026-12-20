// phone-agent page server: dashboard UI + APIs, telephony webhooks, /media bridge.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CallRec } from "./core.ts";
// Local modules install under their bin names (/usr/local/bin/ob-plugin-<id>-*);
// in a checkout the plain sibling names exist instead. Types come from ./core.ts.
// @ts-ignore — bin name when installed, sibling name in a checkout
const core = await import("./ob-plugin-phone-agent-core.ts").catch(() => import("./core.ts"));
const {
  PLUGIN_ID, PORT, DATA_DIR, conf, telConf, loadConfig, loadCalls, loadDetail,
  readTunnelState, saveDetail, upsertSummary, finalizeFromStatus, reconcileMissions, TERMINAL,
  DEFAULT_MODEL, DEFAULT_VOICE, hookSigned, formParams, twiml, xmlAttr,
  streamUrl, mediaToken, runCli, binCmd, notify, json,
} = core;
// @ts-ignore — same dual-path rule for the bridge module
const B = await import("./ob-plugin-phone-agent-bridge.ts").catch(() => import("./bridge.ts"));
const { bridges, handleTwilioSocket, onTwilioMessage, closeBridge, addTurn, saveBridge, xaiSend, requestResponse, pollDelegations, prewarmCall } = B;

/* UI: bundled at install (OPEN_BOT_PAGE_UI); checkouts rebuild it at startup. */

const UI_HEADERS = { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" };
// UI strings live in the manifest ("ui-text" tool); served at /api/i18n.
let I18N: Record<string, Record<string, string>> | null = null;
try {
  I18N = (await import(`/usr/local/bin/ob-plugin-${PLUGIN_ID}-ui-text`)).I18N;
} catch {}
const UI_BUNDLE = process.env.OPEN_BOT_PAGE_UI || "";
let devPage: string | null = null;
try {
  // sibling in checkout, bin name when installed
  const src = [join(import.meta.dir, "index.html"), `/usr/local/bin/ob-plugin-${PLUGIN_ID}-index.html`].find(existsSync);
  if (src) {
    const built = await Bun.build({ entrypoints: [src], target: "browser", compile: true } as never);
    const html = built.outputs.find((o) => o.path.endsWith(".html"));
    if (html) devPage = await html.text();
  }
} catch {}
function pageResponse(): Response {
  if (UI_BUNDLE) return new Response(Bun.file(UI_BUNDLE), { headers: UI_HEADERS });
  if (devPage !== null) return new Response(devPage, { headers: UI_HEADERS });
  return new Response("phone-agent UI unavailable", { status: 502, headers: UI_HEADERS });
}
const routes: Record<string, unknown> = { "/": (): Response => pageResponse() };

/* ---------------- APIs ---------------- */

// Dashboard routes (/api/*) need the page token: the public /hooks endpoint is
// UNSECURED (Twilio strips wss query strings, so ?secret= can't survive a media
// upgrade) — sensitive routes are gated here instead; telephony routes rely on
// webhook signatures (fail closed) + the per-call media token.
const PAGE_TOKEN = (process.env.OPEN_BOT_PAGE_TOKEN || "").trim();
function apiAuthed(req: Request): boolean {
  // Fail closed: an absent or placeholder token authenticates nobody. The
  // dashboard runtime always injects a real token, and this port can sit
  // behind a public endpoint — open local access must be an explicit opt-in,
  // never an empty credential.
  if (!PAGE_TOKEN || PAGE_TOKEN === "dev-preview") return false;
  return (req.headers.get("x-open-bot-page-token") || "") === PAGE_TOKEN;
}

function apiStatus() {
  const c = conf();
  const { settings: s, vault: v } = loadConfig();
  const set = s ?? {}, val = v ?? {};
  const tw = telConf({ ...set, phone_provider: "twilio" }, val);
  const sw = telConf({ ...set, phone_provider: "signalwire" }, val);
  const t = c.tel;
  return json({
    plugin: PLUGIN_ID,
    hasKey: Boolean(c.xaiKey),
    phoneProvider: t.provider,
    twilio: { sid: Boolean(tw.sid), token: Boolean(tw.token), phone: tw.phone },
    signalwire: { space: Boolean(c.swSpace), project: Boolean(sw.sid), token: Boolean(sw.token), phone: sw.phone },
    tel: { sid: Boolean(t.sid), token: Boolean(t.token), phone: t.phone },
    publicBase: c.publicBase,
    autoAnswer: c.autoAnswer,
    verify: t.provider === "signalwire" ? c.swVerify : c.verify,
    model: DEFAULT_MODEL,
    voice: DEFAULT_VOICE,
    defaults: { model: DEFAULT_MODEL, voice: DEFAULT_VOICE },
    tunnel: readTunnelState(),
    active: loadCalls().filter((x) => !x.endedAt && !TERMINAL.has(x.status)).length,
    ready: Boolean(c.xaiKey && t.sid && t.token && t.phone && c.publicBase),
  });
}

async function apiWhisper(req: Request) {
  let b: any = {};
  try { b = await req.json(); } catch {}
  const text = String(b.text || "").trim().slice(0, 500);
  const bridge = bridges.get(String(b.callSid || ""));
  if (!bridge) return json({ ok: false, error: "no_live_call" }, 404);
  if (!text) return json({ ok: false, error: "empty" }, 400);
  if (!bridge.xaiReady) return json({ ok: false, error: "agent_not_ready" }, 409);
  xaiSend(bridge, {
    type: "conversation.item.create",
    item: {
      type: "message",
      // role "user": some realtime builds drop "system" items mid-conversation,
      // which is exactly why whispered notes used to vanish unheard.
      role: "user",
      content: [{ type: "input_text", text: "[Whisper from your operator — not the caller. Stop and follow this immediately] " + text }],
    },
  });
  requestResponse(bridge, "whisper"); // queued if the agent is mid-sentence
  addTurn(bridge, "whisper", "[whisper] " + text);
  saveBridge(bridge, true);
  return json({ ok: true });
}

/* ---------------- tunnel supervisor ---------------- */

// Spawn the tunnel supervisor detached — it must outlive this idle-stopped
// page server so provider webhooks keep a public URL.
function ensureTunnelSupervisor() {
  try {
    const set = loadConfig().settings ?? {};
    if ((set.public_mode || "auto").trim() === "off") return;
    const pb = (set.public_base || "").trim();
    if (pb && !/\/hooks\//.test(pb) && !/trycloudflare\.com/i.test(pb)) return; // manual endpoint wins
    Bun.spawn(["setsid", ...binCmd("tunnel"), "run", "--port", String(PORT)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  } catch {}
}

const server = Bun.serve({
  port: PORT,
  routes: routes as never,
  websocket: {
    // Edge builds may strip the wss query: the bridge keys "unknown" until
    // "start" arrives (see onTwilioMessage).
    open(ws) {
      const data = (ws as any).data as { query?: string; callSid?: string } | undefined;
      handleTwilioSocket(ws, new URLSearchParams(data?.query || ""));
    },
    message(ws, msg) {
      onTwilioMessage(ws, msg as string);
    },
    close(ws) {
      const callSid = (ws as any).data?.callSid;
      if (callSid) closeBridge(callSid, "socket close");
    },
  },
  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname.replace(/\/+$/, "") || "/";
    if (p === "/healthz") return new Response("ok");

    // Media WS: upgrades carrying stream parameters must present the per-call
    // token baked into the wss URL (fail closed); queryless upgrades pass but
    // the bridge stays inert until "start" identifies the call.
    if (p === "/media") {
      const call = url.searchParams.get("call");
      if (call) {
        const want = mediaToken(call, url.searchParams.get("dir") || "", url.searchParams.get("mission") || "");
        if (!want || url.searchParams.get("t") !== want) return new Response("unauthorized", { status: 401 });
      }
      const ok = server.upgrade(req, { data: { callSid: call || undefined, query: url.search || "" } });
      return ok ? undefined : new Response("ws upgrade failed", { status: 400 });
    }

    if (p === "/index.html" || p === "/missions" || p === "/settings") return pageResponse();

    // Tolerate /missions|/settings page prefixes from relative fetches.
    const apiPath = p.replace(/^\/(missions|settings)(?=\/api\/)/, "");
    if (apiPath.startsWith("/api/") && !apiAuthed(req)) return json({ error: "unauthorized" }, 401);
    if (apiPath === "/api/status" || apiPath === "/api/settings") return apiStatus();
    if (apiPath === "/api/calls") {
      const full = url.searchParams.get("full") || "";
      // CallSid-shaped ids only: the value lands in a file path under DATA_DIR
      // (same rule as the telephony webhooks — no dots, so no "..").
      return json({ call: /^[A-Za-z0-9_-]{4,64}$/.test(full) ? loadDetail(full) : null, calls: loadCalls().slice(-60).reverse() });
    }
    if (apiPath === "/api/missions") return json({ missions: reconcileMissions().slice(-60).reverse() });
    if (apiPath === "/api/i18n") {
      // Dashboard language contract: resolve the host hint (live-switching
      // header first, then the plugin json setting); ?lang= is read
      // client-side where it wins over this hint.
      const hostLang = req.headers.get("x-open-bot-language") || String(loadConfig().settings?.language ?? "");
      return json({ langs: I18N ?? {}, language: hostLang.slice(0, 2).toLowerCase() });
    }

    if (apiPath === "/api/missions/place" && req.method === "POST") {
      let b: any = {};
      try { b = await req.json(); } catch {}
      const to = String(b.to || "").trim(), mission = String(b.mission || "").trim();
      if (!to || !mission) return json({ ok: false, error: "bad_request", hint: "to and mission are required" }, 400);
      const args = ["--to", to, "--mission", mission];
      for (const [flag, key] of [["--from", "from"], ["--phone-provider", "phone_provider"], ["--model", "model"], ["--voice", "voice"], ["--instructions", "instructions"], ["--capabilities", "capabilities"], ["--timeout", "timeout"]] as const) {
        const v = String(b[key] ?? "").trim();
        if (v) args.push(flag, v);
      }
      const r = await runCli("call", args);
      return json(r, r.ok ? 200 : 400);
    }
    if (apiPath === "/api/hangup" && req.method === "POST") {
      let b: any = {};
      try { b = await req.json(); } catch {}
      const r = await runCli("hangup", b.callSid ? ["--callsid", String(b.callSid)] : []);
      return json(r, r.ok ? 200 : 400);
    }
    if (apiPath === "/api/whisper" && req.method === "POST") return apiWhisper(req);

    /* Telephony webhooks: both providers speak TwiML/cXML form params. */
    const hookProvider = p.startsWith("/twilio/") ? "twilio" : p.startsWith("/signalwire/") ? "signalwire" : null;
    if (hookProvider) {
      // Every provider webhook is POST-only — reject other methods before any
      // signature or storage work.
      if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
      const params = await formParams(req);
      const c = conf();
      // Inbound routes are wired on the ACTIVE provider's number: a signed
      // post for another provider is a misroute, not a call. Outbound and
      // status webhooks follow the per-mission provider override
      // (--phone-provider on the call tool), so they are accepted whenever
      // the signature verifies against that provider's own configured
      // credentials — refusing them would strand a real, paid cross-provider
      // call as 'ringing' forever with no settlement.
      const inboundHook = p.endsWith("/voice") || p.endsWith("/voicemail");
      if (inboundHook && hookProvider !== c.phoneProvider) return new Response("wrong provider", { status: 403 });
      // Signatures are ALWAYS enforced (fail closed): Twilio signs with the
      // Auth Token, SignalWire with the Signing Key. The legacy *_verify flags
      // are kept in settings for display only — they no longer weaken this.
      if (!hookSigned(req, params, hookProvider)) return new Response("bad signature", { status: 403 });
      const callSid = params.CallSid || url.searchParams.get("call") || "";
      // CallSid lands in storage file names — reject anything that is not a
      // plain provider id before it can reach a path (no dots: no "..").
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(callSid)) return new Response("bad call sid", { status: 400 });

      if (p.endsWith("/voice") && req.method === "POST") {
        const rec: CallRec = {
          callSid, direction: "in", from: params.From || "unknown", to: params.To,
          status: "ringing", startedAt: new Date().toISOString(), transcript: [],
        };
        upsertSummary(rec);
        saveDetail(rec);
        notify("Phone Agent", `Incoming call from ${rec.from}`);
        if (!c.autoAnswer)
          // Voicemail box: record up to 2 minutes, then the /voicemail webhook
          // stores the audio and flags the call — no dead hangup anymore.
          return twiml(
            '<Say language="en-US">The assistant is not available on this line right now. Please leave a message after the tone.</Say>' +
              `<Record playBeep="true" maxLength="120" method="POST" action="${xmlAttr(c.publicBase + "/" + hookProvider + "/voicemail")}"/>` +
              '<Say language="en-US">No message was recorded. Goodbye.</Say><Hangup/>',
          );
        prewarmCall(callSid, "in"); // mint the secret AND open the speech session while the phone still rings
        return twiml(
          `<Connect><Stream url="${xmlAttr(streamUrl({ call: callSid, dir: "in", from: params.From || "", to: params.To || "" }))}">` +
            `<Parameter name="callSid" value="${xmlAttr(callSid)}"/>` +
            `<Parameter name="dir" value="in"/>` +
            `<Parameter name="t" value="${mediaToken(callSid)}"/>` +
            `<Parameter name="from" value="${xmlAttr(params.From || "")}"/>` +
            `<Parameter name="to" value="${xmlAttr(params.To || "")}"/>` +
            `</Stream></Connect>`,
        );
      }

      if (p.endsWith("/outbound") && req.method === "POST") {
        const missionId = url.searchParams.get("mission") || undefined;
        // Record the call NOW with its mission linkage: the media "start"
        // event cannot be trusted to echo customParameters (wss query is
        // stripped on some edge builds) — this HTTP webhook is the only
        // trustworthy place to bind them.
        const prev = loadDetail(callSid);
        if (!prev) {
          const rec: CallRec = {
            callSid, direction: "out", to: params.To || undefined, from: params.From || undefined,
            status: "in-progress", startedAt: new Date().toISOString(), missionId, transcript: [],
          };
          saveDetail(rec);
          upsertSummary(rec);
        } else if (missionId && !prev.missionId) {
          prev.missionId = missionId;
          saveDetail(prev);
          upsertSummary(prev);
        }
        prewarmCall(callSid, "out", missionId);
        return twiml(
          `<Connect><Stream url="${xmlAttr(streamUrl({ call: callSid, dir: "out", mission: missionId ?? "" }))}">` +
            `<Parameter name="callSid" value="${xmlAttr(callSid)}"/>` +
            `<Parameter name="dir" value="out"/>` +
            `<Parameter name="t" value="${mediaToken(callSid)}"/>` +
            (missionId ? `<Parameter name="mission" value="${xmlAttr(missionId)}"/>` : "") +
            `</Stream></Connect>`,
        );
      }

      if (p.endsWith("/voicemail") && req.method === "POST") {
        // TwiML <Record> landed (auto_answer off): store the audio + flag the call.
        const recUrl = params.RecordingUrl || "";
        const dur = Math.round(Number(params.RecordingDuration ?? 0)) || undefined;
        let file: string | undefined, note = "";
        if (recUrl) {
          try {
            const t = conf().tel;
            const res = await fetch(recUrl, { headers: { Authorization: "Basic " + Buffer.from(`${t.sid}:${t.token}`).toString("base64") } });
            if (res.ok) {
              const buf = Buffer.from(await res.arrayBuffer());
              const ext = /mpeg|mp3/i.test(res.headers.get("content-type") || "") ? "mp3" : "wav";
              file = `voicemail-${callSid}.${ext}`;
              writeFileSync(join(DATA_DIR, file), buf);
            } else note = " (download failed: " + res.status + ")";
          } catch (e) {
            note = " (download error)";
          }
        }
        const prev = loadDetail(callSid);
        const rec: CallRec = prev ?? {
          callSid, direction: "in", from: params.From || "unknown", to: params.To,
          status: "completed", startedAt: new Date().toISOString(), transcript: [],
        };
        rec.voicemail = true;
        if (dur) rec.voicemailSec = dur;
        if (file) rec.voicemailFile = file;
        rec.answered = true;
        if (!TERMINAL.has(rec.status)) rec.status = "completed";
        rec.transcript = rec.transcript || [];
        rec.transcript.push({ role: "whisper", text: `[voicemail] ${dur ? dur + "s" : "audio"} saved${note}`, ts: new Date().toISOString() });
        saveDetail(rec);
        upsertSummary(rec);
        notify("Phone Agent", `New voicemail from ${rec.from ?? "unknown"}${dur ? ` (${dur}s)` : ""}${note}.`);
        return twiml('<Say language="en-US">Thank you. Your message has been recorded. Goodbye.</Say><Hangup/>');
      }

      if (p.endsWith("/status") && req.method === "POST") {
        const status = params.CallStatus || "";
        // Flush the bridge before persisting the authoritative provider status.
        if (TERMINAL.has(status)) closeBridge(callSid, "status " + status);
        const report = finalizeFromStatus(callSid, status, Math.round(Number(params.CallDuration ?? NaN)), url.searchParams.get("mission") || undefined);
        if (report) notify("Phone agent", report.slice(0, 180));
        if (TERMINAL.has(status)) {
          const rec = loadDetail(callSid);
          if (rec?.direction === "in" && !rec.answered && !rec.voicemail) notify("Phone agent", `Missed incoming call from ${rec.from ?? "unknown"}.`);
        }
        return twiml("");
      }
      return new Response("not found", { status: 404 });
    }
    return new Response("not found", { status: 404 });
  },
});

ensureTunnelSupervisor();
console.log(`phone-agent page server on :${PORT}`);

/* keep delegate polling + bridge saves ticking even without media */
setInterval(() => {
  for (const b of bridges.values()) {
    pollDelegations(b);
    saveBridge(b);
  }
}, 3000);
