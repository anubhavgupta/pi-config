/**
 * swarm.ts — child pi-agent spawning with a stuck-watchdog.
 *
 * Tools:
 *   swarm_spawn   fan out N child agent tasks (in-process session or pi subprocess)
 *   swarm_status  per-child state, elapsed, last-activity, restarts, result preview
 *   swarm_wait    block until all children settle (done|error|killed|timeout|stuck)
 *   swarm_cancel  kill/abort selected (or all) children
 * Command: /swarm  one-line status summary in the TUI.
 *
 * Watchdog: started on session_start, cleared on session_shutdown. Every 10s it checks
 * running children for (a) activity silence > stuckAfterMs  -> state "stuck" (+ non-intrusive
 * alert into the main session via sendMessage deliverAs nextTurn, + auto-restart if enabled)
 * and (b) total elapsed > timeoutMs -> kill, state "timeout".
 *
 * Subprocess gotcha handled: pi CLI hangs on an open never-written stdin pipe, so children
 * are spawned with stdio ['ignore','pipe','pipe'].
 */
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { spawn, type ChildProcess } from "node:child_process";
import {
  createAgentSession,
  SessionManager,
  type AgentSession,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

type ChildMode = "inproc" | "subproc";
type ChildState = "queued" | "running" | "done" | "error" | "stuck" | "killed" | "timeout";
const TERMINAL: ChildState[] = ["done", "error", "killed", "timeout", "stuck"];

interface Child {
  id: string;
  label: string;
  mode: ChildMode;
  prompt: string;
  cwd: string;
  stuckAfterMs: number;
  timeoutMs: number;
  autoRestart: boolean;
  maxRestarts: number;
  restarts: number;
  state: ChildState;
  startedAt?: number;
  endedAt?: number;
  lastActivityAt?: number;
  result?: string;
  error?: string;
  proc?: ChildProcess;
  session?: AgentSession;
  unsub?: () => void;
  errBuf?: string;
  outBuf?: string;
}

const children: Child[] = [];
let seq = 0;
let runningCount = 0;
const queue: string[] = [];
let defaults = { concurrency: 4, stuckAfterMs: 120_000, timeoutMs: 900_000, autoRestart: false, maxRestarts: 1 };
let watchdog: ReturnType<typeof setInterval> | undefined;
let mainCtx: ExtensionContext | undefined;

const now = () => Date.now();
const preview = (s?: string, n = 240) => (s ? s.replace(/\s+/g, " ").trim().slice(0, n) : undefined);

function settle(c: Child, state: ChildState, result?: string, error?: string) {
  if (TERMINAL.includes(c.state)) return; // idempotent
  c.state = state;
  c.endedAt = now();
  c.result = result ?? c.result;
  c.error = error ?? c.error;
  c.unsub?.(); c.unsub = undefined;
  runningCount = Math.max(0, runningCount - 1);
  pump();
}

function kill(c: Child) {
  if (c.mode === "subproc" && c.proc && !c.proc.killed) {
    c.proc.kill("SIGTERM");
    setTimeout(() => { try { c.proc?.kill("SIGKILL"); } catch {} }, 3000);
  } else if (c.mode === "inproc" && c.session) {
    try { c.session.abort(); } catch {}
  }
}

async function start(c: Child) {
  c.state = "running";
  c.startedAt = now();
  c.lastActivityAt = now();
  runningCount++;
  if (c.mode === "subproc") {
    const proc = spawn("pi", ["--mode", "json", "--no-session", c.prompt], {
      cwd: c.cwd,
      stdio: ["ignore", "pipe", "pipe"], // stdin 'pipe' would hang the pi CLI forever
    });
    c.proc = proc;
    c.outBuf = ""; c.errBuf = "";
    proc.stdout.on("data", (d) => { c.lastActivityAt = now(); c.outBuf! += d; });
    proc.stderr.on("data", (d) => { c.lastActivityAt = now(); c.errBuf = (c.errBuf ?? "") + d; });
    proc.on("close", (code) => {
      let text: string | undefined;
      for (const line of (c.outBuf ?? "").split("\n")) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.type === "message_end" && ev.message?.role === "assistant") {
            const blocks = Array.isArray(ev.message.content) ? ev.message.content : [];
            text = blocks.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
          }
        } catch {}
      }
      if (code === 0) settle(c, "done", text);
      else settle(c, "error", text, `exit ${code}: ${preview(c.errBuf, 200)}`);
    });
  } else {
    try {
      const { session } = await createAgentSession({
        cwd: c.cwd,
        sessionManager: SessionManager.inMemory(),
      });
      c.session = session;
      c.unsub = session.subscribe((ev) => { c.lastActivityAt = now(); void ev; });
      const text = await session.prompt(c.prompt);
      void text;
      settle(c, "done", session.getLastAssistantText());
    } catch (e) {
      settle(c, "error", undefined, String(e).slice(0, 300));
    }
  }
}

function pump() {
  while (runningCount < defaults.concurrency && queue.length > 0) {
    const id = queue.shift()!;
    const c = children.find((x) => x.id === id);
    if (c && c.state === "queued") void start(c);
  }
}

async function restart(c: Child) {
  kill(c);
  c.restarts++;
  c.state = "queued";
  c.startedAt = undefined; c.endedAt = undefined; c.result = undefined; c.error = undefined;
  c.proc = undefined; c.session = undefined; c.outBuf = undefined;
  // runningCount was decremented by settle only when terminal; kill does not settle.
  // Restart path: we are already in the watchdog; re-queue without double counting.
  runningCount = Math.max(0, runningCount - 1);
  queue.push(c.id);
  pump();
}

function alert(pi: ExtensionAPI, msg: string) {
  try { void pi.sendMessage(msg, { deliverAs: "nextTurn" }); } catch {}
  try { if (mainCtx?.hasUI) mainCtx.ui.notify(msg, "warning"); } catch {}
}

function watchdogTick(pi: ExtensionAPI) {
  const t = now();
  for (const c of children) {
    if (c.state !== "running") continue;
    const silent = t - (c.lastActivityAt ?? c.startedAt ?? t);
    if (silent > c.stuckAfterMs) {
      if (c.autoRestart && c.restarts < c.maxRestarts) {
        alert(pi, `[swarm] ${c.label} (${c.id}) stuck: silent ${Math.round(silent / 1000)}s — auto-restart ${c.restarts + 1}/${c.maxRestarts}`);
        void restart(c);
      } else {
        c.state = "stuck";
        c.endedAt = now();
        runningCount = Math.max(0, runningCount - 1);
        alert(pi, `[swarm] ${c.label} (${c.id}) STUCK: silent ${Math.round(silent / 1000)}s, no auto-restart left. swarm_cancel it or raise stuckAfterMs.`);
        pump();
      }
      continue;
    }
    if (c.startedAt && t - c.startedAt > c.timeoutMs) {
      c.state = "timeout";
      c.error = `hard timeout after ${Math.round((t - c.startedAt) / 1000)}s`;
      kill(c);
      c.endedAt = t;
      runningCount = Math.max(0, runningCount - 1);
      alert(pi, `[swarm] ${c.label} (${c.id}) hard-timeout killed.`);
      pump();
    }
  }
}

const TaskSchema = Type.Object({
  label: Type.String({ description: "Short human name for the child" }),
  prompt: Type.String({ description: "Full prompt for the child agent" }),
  cwd: Type.Optional(Type.String({ description: "Working directory for the child (default: caller cwd)" })),
  mode: Type.Optional(StringEnum(["inproc", "subproc"] as const, { description: "in-process session (default) or pi subprocess" })),
  stuckAfterMs: Type.Optional(Type.Number({ description: "Silence window before watchdog flags stuck" })),
  timeoutMs: Type.Optional(Type.Number({ description: "Hard per-child timeout" })),
});

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "swarm_spawn",
    label: "Swarm spawn",
    description:
      "Spawn N child pi agents in parallel (in-process sessions or pi subprocesses). Returns ids. A watchdog flags children as stuck when silent too long; use swarm_status/swarm_wait/swarm_cancel to manage them.",
    parameters: Type.Object({
      tasks: Type.Array(TaskSchema),
      concurrency: Type.Optional(Type.Number({ description: "Max running children (default 4)" })),
      stuckAfterMs: Type.Optional(Type.Number({ description: "Default silence window (ms)" })),
      timeoutMs: Type.Optional(Type.Number({ description: "Default hard timeout (ms)" })),
      autoRestart: Type.Optional(Type.Boolean({ description: "Auto-restart stuck children (default false)" })),
      maxRestarts: Type.Optional(Type.Number({ description: "Max auto-restarts per child (default 1)" })),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async execute(_ctx: ExtensionContext, args: any) {
      const d = args ?? {};
      defaults = {
        concurrency: d.concurrency ?? defaults.concurrency,
        stuckAfterMs: d.stuckAfterMs ?? defaults.stuckAfterMs,
        timeoutMs: d.timeoutMs ?? defaults.timeoutMs,
        autoRestart: d.autoRestart ?? defaults.autoRestart,
        maxRestarts: d.maxRestarts ?? defaults.maxRestarts,
      };
      const spawned: string[] = [];
      for (const t of d.tasks ?? []) {
        const id = `child-${++seq}`;
        const c: Child = {
          id, label: t.label, mode: (t.mode ?? "inproc") as ChildMode, prompt: t.prompt,
          cwd: t.cwd ?? _ctx.cwd,
          stuckAfterMs: t.stuckAfterMs ?? defaults.stuckAfterMs,
          timeoutMs: t.timeoutMs ?? defaults.timeoutMs,
          autoRestart: defaults.autoRestart, maxRestarts: defaults.maxRestarts,
          restarts: 0, state: "queued",
        };
        children.push(c);
        queue.push(id);
        spawned.push(id);
      }
      pump();
      return {
        content: [{ type: "text", text: `Spawned ${spawned.length} child task(s): ${spawned.join(", ")}. Queue=${queue.length}. Use swarm_status to watch.` }],
        details: { spawned, queued: [...queue] },
      };
    },
  });

  pi.registerTool({
    name: "swarm_status",
    label: "Swarm status",
    description: "List all child agents with state (queued|running|done|error|stuck|killed|timeout), elapsed ms, silence ms, restarts, and result preview.",
    parameters: Type.Object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async execute(_ctx: ExtensionContext) {
      const t = now();
      const rows = children.map((c) => ({
        id: c.id, label: c.label, mode: c.mode, state: c.state, restarts: c.restarts,
        elapsedMs: c.startedAt ? (c.endedAt ?? t) - c.startedAt : 0,
        silenceMs: c.state === "running" ? t - (c.lastActivityAt ?? t) : undefined,
        result: preview(c.result), error: c.error,
      }));
      return { content: [{ type: "text", text: JSON.stringify(rows) }], details: { rows }, structuredContent: { rows } };
    },
  });

  pi.registerTool({
    name: "swarm_wait",
    label: "Swarm wait",
    description: "Wait until every child settles (done|error|killed|timeout|stuck) or timeoutMs elapses. Returns final status rows.",
    parameters: Type.Object({
      timeoutMs: Type.Optional(Type.Number({ description: "Max wait (default 300000)" })),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async execute(_ctx: ExtensionContext, args: any) {
      const limit = now() + (args?.timeoutMs ?? 300_000);
      while (now() < limit) {
        const unsettled = children.filter((c) => !TERMINAL.includes(c.state));
        if (unsettled.length === 0) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      const rows = children.map((c) => ({ id: c.id, label: c.label, state: c.state, restarts: c.restarts, result: preview(c.result), error: c.error }));
      const settled = children.every((c) => TERMINAL.includes(c.state));
      return { content: [{ type: "text", text: settled ? "All children settled." : "Wait timed out; children still unsettled." }], details: { settled, rows }, structuredContent: { settled, rows } };
    },
  });

  pi.registerTool({
    name: "swarm_cancel",
    label: "Swarm cancel",
    description: "Kill/abort the given child ids (or all non-settled children when ids omitted).",
    parameters: Type.Object({ ids: Type.Optional(Type.Array(Type.String())) }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async execute(_ctx: ExtensionContext, args: any) {
      const targets = children.filter((c) => (args?.ids ? args.ids.includes(c.id) : !TERMINAL.includes(c.state)));
      let cancelled = 0;
      for (const c of targets) {
        // stuck is terminal for WAIT semantics, but cancel must still clean it up
        if (["done", "error", "killed", "timeout"].includes(c.state)) continue;
        c.state = "killed";
        c.error = c.error ?? "cancelled by swarm_cancel";
        kill(c);
        c.endedAt = now();
        runningCount = Math.max(0, runningCount - 1);
        cancelled++;
      }
      // drop cancelled ids from queue
      for (let i = queue.length - 1; i >= 0; i--) {
        const c = children.find((x) => x.id === queue[i]);
        if (c && c.state === "killed") queue.splice(i, 1);
      }
      pump();
      return { content: [{ type: "text", text: `Cancelled ${cancelled} child(ren).` }], details: { cancelled: targets.map((c) => c.id), cancelledCount: cancelled } };
    },
  });

  pi.registerCommand("swarm", {
    description: "Show swarm child status",
    handler: async (_n, ctx) => {
      const rows = children.map((c) => `${c.id} ${c.label}:${c.state}${c.restarts ? `(r${c.restarts})` : ""}`);
      ctx.ui.notify(rows.length ? rows.join(" | ") : "swarm: no children", "info");
    },
  });

  pi.on("session_start", (_e, ctx) => {
    mainCtx = ctx;
    if (watchdog) clearInterval(watchdog);
    watchdog = setInterval(() => watchdogTick(pi), 10_000);
  });

  pi.on("session_shutdown", () => {
    if (watchdog) { clearInterval(watchdog); watchdog = undefined; }
    for (const c of children) {
      if (!TERMINAL.includes(c.state)) {
        c.state = "killed";
        c.error = c.error ?? "session shut down";
        kill(c);
        c.endedAt = now();
      }
      c.unsub?.(); c.unsub = undefined;
    }
    queue.length = 0;
    runningCount = 0;
  });
}