/**
 * dsh-work-gate — a construction gate for DSH agents
 *
 * Two conditions, both checked inside tools/pre-execute (the only hook that can
 * actually veto a tool call before it runs):
 *
 *   1. Multi-file: this turn has touched more than `threshold` distinct files
 *      via write/edit. Five files in one turn is an implementation task, not a
 *      one-line fix — the agent should hand it to a subagent or say why not.
 *
 *   2. Long-run: this turn has made more than `longRunCalls` tool calls and
 *      never delegated once, and is now about to write. That pattern is
 *      "explored for fifteen rounds, then did it myself" — the exact behaviour
 *      this gate exists to interrupt.
 *
 * Both fire at most once per user turn and clear immediately, so a deliberate
 * override is one extra call away.
 *
 * run_code is never counted (it is the PTC transport, not a construction step),
 * and neither are shell tools (reading state is not building state).
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export const name = "dsh-work-gate";
export const version = "0.4.4";
export const inject = ["tools"];

const CONSTRUCTION = new Set(["write", "edit"]);
const DELEGATION = new Set(["subagent", "subagent_fork", "send_message"]);
const FILE_KEYS = ["file_path", "path", "target_file", "filename"];

function fileKey(args) {
  if (typeof args === "string") {
    try { args = JSON.parse(args); } catch { return undefined; }
  }
  if (args === null || typeof args !== "object") return undefined;
  for (const k of FILE_KEYS) {
    const v = args[k];
    if (typeof v === "string" && v.length > 0) return v.replace(/\\/g, "/").toLowerCase();
  }
  return undefined;
}

export function apply(ctx, config) {
  const threshold = typeof config.threshold === "number" && config.threshold > 0 ? config.threshold : 5;
  const longRunCalls = typeof config.longRunCalls === "number" && config.longRunCalls > 0 ? config.longRunCalls : 20;
  const enabled = config.enabled !== false;
  const logPath = typeof config.logPath === "string" && config.logPath.length > 0
    ? config.logPath
    : join(homedir(), ".dsh", "state", "work-gate.log");

  const log = (line) => {
    try {
      mkdirSync(dirname(logPath), { recursive: true });
      appendFileSync(logPath, new Date().toISOString() + " " + line + "\n", "utf8");
    } catch { /* logging must never break the gate */ }
  };

  log("apply: threshold=" + threshold + " longRunCalls=" + longRunCalls + " enabled=" + enabled);
  if (!enabled) return;

  const touched = new WeakMap();   // agent -> Set<normalised path>
  const calls = new WeakMap();     // agent -> number of tool calls this turn
  const delegated = new WeakSet(); // agent -> has called subagent/send_message this turn
  const warned = new WeakSet();    // agent -> long-run gate already fired this turn

  ctx.on("tools/pre-execute", (exec, next) => {
    if (!exec) return next();

    const agent = exec.agent;
    if (agent !== undefined && agent !== null) {
      calls.set(agent, (calls.get(agent) || 0) + 1);
      if (DELEGATION.has(exec.name)) delegated.add(agent);
    }
    if (!CONSTRUCTION.has(exec.name)) return next();
    if (agent === undefined || agent === null) return next();

    const key = fileKey(exec.arguments);
    let set = touched.get(agent);
    if (set === undefined) { set = new Set(); touched.set(agent, set); }
    if (key !== undefined) set.add(key);

    const n = calls.get(agent) || 0;
    if (n >= longRunCalls && !delegated.has(agent) && !warned.has(agent)) {
      warned.add(agent);
      set.clear();
      log("DENY long-run: calls=" + n + " no-delegation");
      return {
        kind: "deny",
        reason:
          "This turn has made " + n + " tool calls and never delegated. You are about to start editing, " +
          "which usually means this is a whole task rather than a small fix. " +
          "Consider handing it to a subagent first. (Call again if it really is yours — this only fires once.)",
      };
    }

    if (set.size > threshold) {
      const size = set.size;
      set.clear();
      log("DENY multi-file: size=" + size);
      return {
        kind: "deny",
        reason:
          "This turn has already touched " + size + " distinct files. That is a task, not a one-line change. " +
          "Hand it to a subagent, or say why it has to be you. (Cleared — the next call goes through.)",
      };
    }
    return next();
  });

  ctx.on("agent/pre-step", ({ agent, messages }, next) => {
    try {
      if (Array.isArray(messages) && messages.some((m) => m && m.source && m.source.kind === "user")) {
        touched.delete(agent);
        calls.delete(agent);
        delegated.delete(agent);
        warned.delete(agent);
      }
    } catch { /* ignore */ }
    return next();
  });
}
