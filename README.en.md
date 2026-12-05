# dsh-work-gate

[简体中文](README.md) · **English**

A [DSH](https://github.com/deepseek-ai/deepseek-harness) plugin that stops one specific thing: an agent quietly doing a whole task by itself when it should have handed it off.

You have probably seen it happen. It reads a dozen files, runs seven searches, fires off a few commands, and then starts editing files one at a time. By the fifth or sixth file you realise this was never a small fix. It should have gone to a subagent, or it should have asked you first.

This plugin grabs it right at that moment. It does not nudge. It rejects the tool call and makes the agent account for itself.

---

## Two rules

Both hang off `tools/pre-execute`, which is the only place in DSH where you can say no to a tool call before it actually runs.

### One: too many files

This turn, the agent has already touched more than `threshold` distinct files with `write` or `edit`, and now it wants to write again.

Five files is no longer a quick patch. That is a whole piece of work. Stopping it here means the agent either switches hands or explains why it has to do this one itself.

> This turn has touched 6 distinct files. That is not a patch, that is a task.
> Delegate it, or explain in your reply why you have to do it yourself. (Counter reset, the next call goes through.)

### Two: long research, no delegation

This turn has made more than `longRunCalls` tool calls without delegating a single time, and now it wants to start writing.

Twenty rounds of digging followed by doing it all by hand. That is the pattern. By then the work is mapped out, and that is exactly when it should leave your hands.

> This turn has called 21 tools without delegating once, and is now about to write.
> This is probably not a patch, it is a full task. Stop and consider delegating it.
> (If it really is yours, the next call goes through. This only fires once.)

Each rule fires at most once per user turn, then resets. You can force your way through, but the cost is one extra call.

**It is just a speed bump. You can force your way through; it will cost you a beat.**

## What it deliberately ignores

| Tool | Why |
| --- | --- |
| `run_code` | Every tool call in PTC mode goes through it. Counting it would make the gate fire at everything. |
| `subagent` / `subagent_fork` / `send_message` | Delegating is the behaviour we want. Seeing one marks the turn as "this agent knows how to hand things off". |
| shell / read / search | Reading state is not building state. Only `write` and `edit` count towards the file tally. |

## Install

```bash
npm install dsh-work-gate
```

Enable the bundle in your DSH profile. The package ships its own `cordis.patch.yml`, so installing it through the plugin manager is enough.

Manual install (this is how the repo itself runs): copy the directory to `~/.dsh/profiles/<profile>/node_modules/dsh-work-gate`, add `"dsh-work-gate": "0.4.1"` to `dependencies`, append `"dsh-work-gate"` to the end of `dsh.profile.bundles`, then restart DSH.

## Tuning

The defaults are set for a workflow that is half conversation, half small fixes:

```yaml
- insert:
    - id: work-gate
      name: dsh-work-gate
      config:
        threshold: 5        # deny once this turn has touched this many files
        longRunCalls: 20    # deny when this many calls happened without delegation and it wants to write
        enabled: true
        logPath: "~/.dsh/state/work-gate.log"
```

A few common adjustments:

- If you **never** want a turn to touch more than two or three files, drop `threshold` to 3. The cost is that a legitimate refactor gets stopped too.
- If your work is usually long read-only research followed by one small write, raise `longRunCalls` to 30 or 40.
- `enabled: false` keeps the plugin installed but dormant. It still writes the `apply` line, so you can confirm it loaded.

## Checking that it works

It appends a line to `logPath` (default `~/.dsh/state/work-gate.log`) whenever something happens:

```
2026-12-05T01:45:47.540Z apply: threshold=5 longRunCalls=20 enabled=true
2026-12-05T01:46:44.776Z pre-execute: name=write agent=ok
2026-12-05T01:46:44.812Z count: 3 key=.../wgv3-3.txt
2026-12-05T01:46:44.827Z DENY multi-file: size=6
```

If you only see the `apply` line and no `pre-execute` lines, the plugin loaded but has not been touched yet. Write a file and check again.

## How it got built

This section is probably the most useful part if you are writing something similar. Getting a DSH plugin to see tool calls took three attempts. The first two failed, and neither failure looks like anything you would find in the docs.

### Attempt one: read `agent.session.events`

It was the obvious move. A session object must have its own event log, right? Just count on that.

**It does not have one.** In `@deepseek-ai/dsh-session/lib/index.js`, the `Session` class exposes `log`, `header`, `eventsSnapshot`, `firstLiveSeq`, plus the getters `get surface()`, `get id()`, `get seq()`. No `events`.

You get `undefined`. `Array.isArray(undefined)` is false. The hook quietly passes through every single time. The plugin looks installed and does absolutely nothing.

The older accessors that used to exist (`snapshotEvents`, `ownEvents()`, `eventAt(seq)`) are all marked `@deprecated` now.

**Lesson:** a field that silently becomes `undefined` is much harder to debug than a crash. Log a line the first time your hook runs, or you will never know whether it ran at all.

### Attempt two: count in `tools/post-execute`

I copied what `@deepseek-ai/dsh-repeat-tool-reminder` does. Keep a `WeakMap<Agent, Chain>`, increment in `tools/post-execute`, clear in `agent/pre-step` when a user message arrives.

Twelve unit tests against a mocked pipeline. All green. Shipped it, and it never fired once.

**The reason is that under PTC, inner tool calls go through the executor's `prepare()` path, and what the post-execute side sees is not the same thing.** Whether that is a bug or by design I cannot tell you, but the effect is the same: for a gate that has to act before the call, after-the-fact accounting is unreliable.

### Attempt three: put everything in `tools/pre-execute`

Drop the idea of a separate accounting hook and count inside the gate itself:

- every tool call bumps a counter
- every `write` / `edit` inserts a normalised path into a set
- thresholds are checked in the same handler, right before returning

That is what ships now. It runs, it logs, and it has actually stopped things.

The hook point looks like this:

```js
// @deepseek-ai/dsh-tools/lib/pipeline.js
waterfall(carrier, "tools/pre-execute", exec, () => Promise.resolve({ kind: "allow" }));
// the denial is materialised a few lines later
```

`tools/pre-execute` has the signature `(exec, next)`, where `exec` carries `{ agent, name, arguments }`. Returning `{ kind: "deny", reason: "..." }` rejects the call. Calling `next()` lets it through.

### Two more traps that cost me half an hour each

- **`export const name` is mandatory.** A module that only exports `export function apply(ctx, config)` gets silently skipped and never loads. The name also has to match the `name:` field in `cordis.patch.yml` exactly. If your plugin "installs but does nothing", check this first.
- **`cordis.patch.yml` overrides your defaults in code.** Writing `const threshold = ... : 5` inside `index.js` does nothing while the patch file pins `threshold: 3`. The file wins. Change both.

## Cost

One check per tool call. No I/O except the single log line written when it denies. Four thousand bytes of code, zero runtime dependencies. A denial costs one extra round trip, which is the whole point.

## What it cannot do

- It cannot tell whether a task *should* be delegated. It only judges whether the shape looks like one. Guess wrong, and the cost is one extra call.
- It cannot save an agent that is doing the work badly. It can only force one sentence of accounting before the sixth file.
- It is per-agent. A subagent has its own counters, and a subagent doing its assigned work will not be stopped by the parent session's state.

## License

MIT
