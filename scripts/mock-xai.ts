#!/usr/bin/env bun
/**
 * phone-agent — mock xAI realtime for local stress tests. NOT installed.
 *
 * Mimics enough of the xAI realtime API to exercise the media bridge without
 * x.ai, and DETERMINISTICALLY replays the transient failure seen in testing:
 * the FIRST WebSocket connection is closed immediately, so the plugin must
 * re-mint a client secret and reconnect (resilience path). Later connections
 * behave like a minimal voice agent: it transcribes, speaks a short line, then
 * calls hang_up_call so the test call ends on its own.
 *
 * MOCK_SCENARIO=inbound adds a scripted French inbound-call flow:
 * greeting on response.create → caller asks to leave a message → take_message
 * tool call → message transcription while muted → thanks + hang_up_call.
 *
 * Usage: bun scripts/mock-xai.ts [port]
 * Point the plugin at it: ob-plugin settings phone-agent gateway_base=http://127.0.0.1:4091
 */

const PORT = Number(process.argv[2] ?? 4091);
const SCENARIO = process.env.MOCK_SCENARIO || "";
let mints = 0;
let attempts = 0;

// Refuse to double-start: a zombie instance holding the port poisons tests
// silently (an old script replays instead of the new one).
try {
  const h = await fetch(`http://127.0.0.1:${PORT}/healthz`, { signal: AbortSignal.timeout(800) });
  if (h.ok) {
    console.error(`[mock-xai] port ${PORT} already serving — kill the old instance first (fuser -k ${PORT}/tcp)`);
    process.exit(1);
  }
} catch {}

function log(...a: unknown[]) {
  console.log("[mock-xai]", new Date().toISOString().slice(14, 23), ...a);
}

/* pcm16 24 kHz b64 tone (300 ms of 440 Hz) */
function tone(): string {
  const n = Math.floor(24000 * 0.3);
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 24000) * 9000);
  return Buffer.from(pcm.buffer, 0, pcm.byteLength).toString("base64");
}

type St = { fired: boolean; stage: string; n: number; stageAt: number; whisper: string };
/* websocket side */
const sockets = new Map<any, St>();

Bun.serve({
  port: PORT,
  websocket: {
    open(ws) {
      attempts++;
      log("WS attempt #", attempts);
      sockets.set(ws, { fired: false, stage: SCENARIO === "inbound" ? "greet" : "", n: 0, stageAt: Date.now(), whisper: "" });
      if (attempts === 1) {
        log("attempt 1: simulating transient death (immediate close)");
        setTimeout(() => {
          try {
            ws.close(1000, "simulated transient failure");
          } catch {}
        }, 120);
      }
    },
    message(ws, raw) {
      let m: any;
      try {
        m = JSON.parse(String(raw));
      } catch {
        return;
      }
      const t = String(m.type || "");
      if (t !== "input_audio_buffer.append") log("←", t, m.call_id ?? "");
      const st = sockets.get(ws);
      if (!st) return;

      /* ---- scripted French inbound scenario (and its variants) ---- */
      if (SCENARIO.startsWith("inbound")) {
        const say = (obj: unknown, delay: number) =>
          setTimeout(() => {
            try {
              ws.send(JSON.stringify(obj));
            } catch {}
          }, delay);
        if (t === "session.update") {
          try {
            const sess = (m.session ?? {}) as any;
            const reqUrl = String((ws.data as any)?.url || "");
            const u = new URL(reqUrl || "http://x/v1/realtime");
            require("node:fs").writeFileSync(
              "/tmp/opencode/mock-xai-session.json",
              JSON.stringify({ voice: sess.voice, instructions: sess.instructions, model: u.searchParams.get("model"), tools: (sess.tools ?? []).map((x: any) => x.name) }, null, 1),
            );
          } catch {}
          return;
        }
        if (t === "conversation.item.create" && m.item?.content) {
          const txt = String(m.item.content?.[0]?.text || "");
          if (txt.includes("[Whisper")) {
            st.whisper = txt.replace(/^\[Whisper[^\]]*\]\s*/i, "").trim();
            log("inbound: whisper received →", st.whisper.slice(0, 60));
          }
          return;
        }
        if (t === "response.create") {
          const nudgeInstr = m.response?.instructions ? String(m.response.instructions) : "";
          if (nudgeInstr) {
            try { require("node:fs").writeFileSync("/tmp/opencode/mock-xai-nudge.json", JSON.stringify({ instructions: nudgeInstr.slice(0, 200) })); } catch {}
          }
          if (st.whisper) {
            const w = st.whisper;
            st.whisper = "";
            log("inbound: acknowledging whisper");
            say({ type: "response.output_audio_transcript.delta", delta: "Entendu! " + w + " C'est noté." }, 60);
            for (let i = 0; i < 5; i++) say({ type: "response.output_audio.delta", delta: tone() }, 100 + i * 100);
            say({ type: "response.done" }, 700);
            return;
          }
          if (st.stage === "greet" || !st.stage) {
            st.stage = "await_name";
            st.stageAt = Date.now();
            log("inbound: greeting (response.create)");
            say({ type: "response.output_audio_transcript.delta", delta: "Allô! Vous êtes chez Justin, je suis son assistant." }, 60);
            for (let i = 0; i < 5; i++) say({ type: "response.output_audio.delta", delta: tone() }, 100 + i * 100);
            say({ type: "response.done" }, 700);
          } else if (st.stage === "needs") {
            // After the bridge REFUSED our hang-up: ask what the caller needs.
            st.stage = "await_ask2";
            st.stageAt = Date.now();
            log("inbound: hang-up refused → asking what the caller needs");
            say({ type: "response.output_audio_transcript.delta", delta: "Miguel, et que puis-je faire pour vous aujourd'hui?" }, 60);
            for (let i = 0; i < 5; i++) say({ type: "response.output_audio.delta", delta: tone() }, 100 + i * 100);
            say({ type: "response.done" }, 700);
          } else if (st.stage === "wrap") {
            st.stage = "bye";
            log("inbound: thanks + goodbye");
            say({ type: "response.output_audio_transcript.delta", delta: "Merci Coralie! Je vais transmettre le message à Justin. Au revoir!" }, 60);
            for (let i = 0; i < 5; i++) say({ type: "response.output_audio.delta", delta: tone() }, 100 + i * 100);
            say({ type: "response.done" }, 700);
            say({ type: "response.output_item.done", item: { type: "function_call", call_id: "mock-bye-1", name: "hang_up_call", arguments: "{}" } }, 800);
          }
          return;
        }
        if (t === "input_audio_buffer.append") {
          // Fire each scripted beat only after real time has passed in the
          // stage — wall-clock, immune to tone pacing and reconnects.
          st.n++;
          const BYE = SCENARIO.includes("bye"); // variant: caller asks to hang up instead of leaving a message
          if (st.stage === "await_name" && st.n >= 40 && Date.now() - st.stageAt > 2500) {
            st.stage = "hang_attempted";
            st.stageAt = Date.now();
            log("inbound: caller says their name → model tries hang_up_call (the bug)");
            say({ type: "conversation.item.input_audio_transcription.completed", transcript: "Miguel" }, 60);
            say({ type: "response.done" }, 120);
            say({ type: "response.output_item.done", item: { type: "function_call", call_id: "mock-hang-1", name: "hang_up_call", arguments: "{}" } }, 200);
          } else if (st.stage === "await_ask2" && st.n >= 40 && Date.now() - st.stageAt > 2500) {
            if (BYE) {
              st.stage = "bye_said";
              log("inbound: caller explicitly asks to hang up (goodbye regex case)");
              say({ type: "conversation.item.input_audio_transcription.completed", transcript: "Non merci, je vais vous laisser. Raccroche!" }, 60);
              say({ type: "response.done" }, 120);
              say({ type: "response.output_item.done", item: { type: "function_call", call_id: "mock-bye-2", name: "hang_up_call", arguments: "{}" } }, 200);
              return;
            }
            st.stage = "await_msg";
            st.n = 0;
            st.stageAt = Date.now();
            log("inbound: caller asks → take_message");
            say({ type: "conversation.item.input_audio_transcription.completed", transcript: "Bonjour, est-ce que je pourrais laisser un message à Justin?" }, 60);
            say({ type: "response.done" }, 120);
            say({ type: "response.output_item.done", item: { type: "function_call", call_id: "mock-msg-1", name: "take_message", arguments: "{}" } }, 200);
          } else if (st.stage === "await_msg" && st.n >= 40 && Date.now() - st.stageAt > 1500) {
            st.stage = "msg_said";
            log("inbound: caller speaks the message (post-beep)");
            say({ type: "conversation.item.input_audio_transcription.completed", transcript: "Oui! C'est Coralie. Dis à Justin que je passerai demain vers dix heures. Merci!" }, 400);
            say({ type: "response.done" }, 900);
          }
          return;
        }
        // The bridge sends tool results as conversation.item.create with an
        // embedded function_call_output item (not as a top-level message).
        const fnOut = t === "conversation.item.create" && m.item?.type === "function_call_output" ? m.item : null;
        if (fnOut && fnOut.call_id === "mock-hang-1") {
          const refused = /Refused/i.test(String(fnOut.output || ""));
          require("node:fs").writeFileSync("/tmp/opencode/mock-xai-hangup.json", JSON.stringify({ refused, output: String(fnOut.output || "").slice(0, 120) }));
          log("inbound: hang_up_call →", refused ? "BLOCKED by bridge ✓" : "ALLOWED (unexpected!): " + String(fnOut.output).slice(0, 60));
          st.stage = "needs";
          st.stageAt = Date.now();
          st.n = 0;
          return;
        }
        if (fnOut && fnOut.call_id === "mock-msg-1") {
          st.stage = "wrap";
          log("inbound: voicemail finalized by bridge →", String(fnOut.output || "").slice(0, 80));
          return;
        }
        if (fnOut && fnOut.call_id === "mock-bye-2") {
          const allowed = /Call ended/i.test(String(fnOut.output || ""));
          require("node:fs").writeFileSync("/tmp/opencode/mock-xai-bye.json", JSON.stringify({ allowed, output: String(fnOut.output || "").slice(0, 100) }));
          log("inbound: goodbye hang_up_call →", allowed ? "ALLOWED ✓" : "REFUSED (unexpected!)");
          return;
        }
        return;
      }

      /* ---- legacy generic flow (outbound tests) ---- */
      if (st.fired) return;
      if (t === "session.update") {
        // Record what the bridge asked for (voice, prompt, model) so tests
        // can assert per-mission params actually reached the model.
        try {
          const sess = (m.session ?? {}) as any;
          const reqUrl = String((ws.data as any)?.url || "");
          const u = new URL(reqUrl || "http://x/v1/realtime");
          require("node:fs").writeFileSync(
            "/tmp/opencode/mock-xai-session.json",
            JSON.stringify({ voice: sess.voice, instructions: sess.instructions, model: u.searchParams.get("model"), tools: (sess.tools ?? []).map((x: any) => x.name) }, null, 1),
          );
        } catch {}
        log("session.update accepted (voice=" + (m.session?.voice ?? "?") + ")");
        return;
      }
      if (t === "input_audio_buffer.append") {
        st.fired = true; // one scripted turn per session
        const say = (obj: unknown, delay: number) =>
          setTimeout(() => {
            try {
              ws.send(JSON.stringify(obj));
            } catch {}
          }, delay);
        say({ type: "conversation.item.input_audio_transcription.completed", transcript: "Hello? Who is this?" }, 60);
        say({ type: "response.output_audio_transcript.delta", delta: "Hi! This is the mock agent speaking. " }, 120);
        say({ type: "response.output_audio_transcript.delta", delta: "Everything works, goodbye!" }, 140);
        for (let i = 0; i < 6; i++) say({ type: "response.output_audio.delta", delta: tone() }, 200 + i * 120);
        say({ type: "response.done" }, 1100);
        say(
          {
            type: "response.output_item.done",
            item: { type: "function_call", call_id: "mock-call-1", name: "hang_up_call", arguments: "{}" },
          },
          1200,
        );
      }
    },
    close(ws) {
      sockets.delete(ws);
      log("WS closed");
    },
  },
  async fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === "/v1/realtime") {
      const ok = server.upgrade(req, { data: { url: req.url } });
      return ok ? undefined : new Response("upgrade failed", { status: 400 });
    }
    if (req.method === "POST" && url.pathname === "/v1/realtime/client_secrets") {
      await req.text();
      mints++;
      log("client_secrets mint #", mints);
      return Response.json({
        value: "mock-secret-" + mints,
        expires_at: new Date(Date.now() + 300000).toISOString(),
      });
    }
    if (url.pathname === "/healthz") return new Response("ok");
    return new Response("mock-xai: not found " + url.pathname, { status: 404 });
  },
});

log(`mock xAI (HTTP mint + realtime WS) on http://127.0.0.1:${PORT}`);
