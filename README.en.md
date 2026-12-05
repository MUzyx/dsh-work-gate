# dsh-work-gate

[简体中文](README.md) · **English**

**English** · [简体中文](README.zh-CN.md)

A [DSH](https://github.com/deepseek-ai/deepseek-harness) plugin that vetoes construction when the agent is clearly doing a whole task itself instead of delegating.

If you have ever watched an agent read twelve files, run six searches, then start hand-editing everything one file at a time — this gate is for you. It does not nag. It declines the tool call and makes the agent justify itself.

---

## What it does

Two conditions, both evaluated inside `tools/pre-execute` — the only hook in DSH that can actually veto a tool call before it runs.

### 1. Multi-file

This turn has already touched more than `threshold` **distinct files** through `write` / `edit`.

Five files in one turn is an implementation task, not a one-line fix. The gate denies the call.

> This turn has already touched 6 distinct files. That is a task, not a one-line change.
> Hand it to a subagent, or say why it has to be you. (Cleared — the next call goes through.)

### 2. Long-run

This turn has made more than `longRunCalls` tool calls, **never delegated once**, and is now about to write.

That pattern — "explored for fifteen rounds, then did it myself" — is precisely the behaviour this gate exists to interrupt.

> This turn has made 21 tool calls and never delegated. You are about to start editing,
> which usually means this is a whole task rather than a small fix.
> Consider handing it to a subagent first. (Call again if it really is yours — this only fires once.)

Both conditions fire **at most once per user turn** and clear immediately. A deliberate override costs exactly one extra call. The gate is a speed bump, not a wall.

## What it deliberately ignores

| Tool | Why |
| --- | --- |
| `run_code` | It is the PTC transport layer, not a construction step. Counting it would make the gate fire on everything. |
| `subagent` / `subagent_fork` / `send_message` | Delegating is the desired behaviour. Seeing one of these marks the turn as "this agent knows how to hand work off". |
| Shell / read / search tools | Reading state is not building state. Only `write` and `edit` count toward the file total. |

## Install

```bash
npm install dsh-work-gate
```

Then make sure the bundle is enabled in your DSH profile. The package ships its own `cordis.patch.yml`, so installing through the plugin manager is enough.

Manual install (what this repo was developed against): copy the folder into `~/.dsh/profiles/<profile>/node_modules/dsh-work-gate`, add `"dsh-work-gate": "0.4.1"` to `dependencies`, and append `"dsh-work-gate"` to `dsh.profile.bundles`. Restart DSH.

## Configure

Defaults are chosen for a mixed workflow — half conversation, half small edits:

```yaml
- insert:
    - id: work-gate
      name: dsh-work-gate
      config:
        threshold: 5        # distinct files per turn before denying
        longRunCalls: 20    # tool calls without delegation before denying a write
        enabled: true
        logPath: "~/.dsh/state/work-gate.log"
```

**Tuning guidance**

- Lower `threshold` (3) if you *never* want the agent editing more than a couple of files per turn. Expect friction on legitimate refactors.
- Raise `longRunCalls` (30-40) if your work routinely involves long read-heavy investigation followed by one small write.
- Set `enabled: false` to keep the plugin installed but dormant. It will still log its `apply` line, so you can confirm it loaded.

## Verification

The plugin appends one line per event to `logPath` (default `~/.dsh/state/work-gate.log`):

```
2026-12-05T01:45:47.540Z apply: threshold=5 longRunCalls=20 enabled=true
2026-12-05T01:46:44.776Z pre-execute: name=write agent=ok
2026-12-05T01:46:44.812Z count: 3 key=.../wgv3-3.txt
2026-12-05T01:46:44.827Z DENY multi-file: size=6
```

If you see the `apply` line but never a `pre-execute` line, the plugin loaded but nothing has triggered it yet — that is expected. Write a file and check again.

## How it works, and the two ways that do not work

This is the part worth reading if you are building something similar. Getting a DSH plugin to observe tool calls took three attempts; the first two failed for reasons that are not obvious from the documentation.

### ❌ Attempt 1: read `agent.session.events`

The obvious idea — the session object must hold its own event log, so just count events on it.

**It does not exist.** The `Session` class in `@deepseek-ai/dsh-session/lib/index.js` exposes `log`, `header`, `eventsSnapshot`, `firstLiveSeq`, `get surface()`, `get id()`, `get seq()` — but no `events` property at all. Reading it yields `undefined`, `Array.isArray(undefined)` is false, and the hook silently falls through on every call. The plugin looks installed, logs nothing, and intercepts nothing.

The historical accessors (`snapshotEvents`, `ownEvents()`, `eventAt(seq)`) are all marked `@deprecated`.

**Lesson:** a silently-undefined field is worse than a crash. Add a log line the first time your hook runs, or you will never know it did.

### ❌ Attempt 2: count in `tools/post-execute`

Copying `@deepseek-ai/dsh-repeat-tool-reminder` — keep a `WeakMap<Agent, Chain>`, increment in `tools/post-execute`, reset on `agent/pre-step` when a user message arrives.

12/12 unit tests passed against a mocked pipeline. It never fired in production.

**Under PTC, inner tool calls go through the executor's `prepare()` path, and the post-execute side does not see them the same way.** Whether that is a bug or a design choice, the effect is the same: accounting that happens after the call is unreliable for a gate that must act before it.

### ✅ Attempt 3: do everything in `tools/pre-execute`

Stop relying on a separate accounting hook. Count inside the gate itself:

- increment the call counter for **every** tool call
- add the normalised path for **every** `write`/`edit`
- check the thresholds in the same handler, before returning

That is the current implementation. It runs, it logs, and it denies.

Relevant hook plumbing, for reference:

```js
// @deepseek-ai/dsh-tools/lib/pipeline.js
waterfall(carrier, "tools/pre-execute", exec, () => Promise.resolve({ kind: "allow" }));
// denial is materialised a few lines later
```

`tools/pre-execute` receives `(exec, next)` where `exec` has `{ agent, name, arguments }`. Return `{ kind: "deny", reason: "..." }` to veto; call `next()` to pass through.

### Two smaller things that cost time

- **`export const name` is mandatory.** A module with only `export function apply(ctx, config)` is silently not loaded. The name must match the `name:` field in `cordis.patch.yml`. If your plugin "loads" but never runs, check this first.
- **`cordis.patch.yml` overrides code defaults.** Changing `const threshold = ... : 5` in `index.js` does nothing if the patch file pins `threshold: 3`. The file wins. Change both.

## Observed cost

One gate evaluation per tool call, no I/O except a single `appendFileSync` when a decision fires. 4,000 bytes of code, zero runtime dependencies. The denial message costs one extra round-trip, which is the point.

## Limits

- It cannot tell whether a task *should* have been delegated — only that the pattern looks like one that usually should. False positives cost one extra tool call.
- It does not prevent the agent from doing the work badly; it only forces a moment of self-justification before the sixth file.
- It is per-agent. Subagents have their own counters, so a subagent doing its assigned multi-file task is not blocked by the parent's state.

## License

MIT
