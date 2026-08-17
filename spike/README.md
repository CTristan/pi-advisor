# Advisor feasibility spike

A read-only probe harness that verifies, against a pinned Pi version and provider, whether the real-time watchdog can be built from Pi's public extension and SDK APIs. It produces a capability matrix (`VERIFIED` / `CONDITIONAL` / `BLOCKED`) and a go/no-go decision. No production code lives here, and the harness never writes outside the scratch project or its trace directory.

## What it probes

Six deterministic probes, one per watchdog capability:

- `context`: which events expose the full transcript and which expose reasoning blocks, recorded separately per provider/model
- `concurrency`: reviewer work overlaps primary tool execution and never delays a sibling tool
- `delivery`: steer, aside, and preserve routing against Pi's three channels
- `abort`: whether queued steer merely waits and whether `ctx.abort()` cancels in-flight tools
- `lifecycle`: stale-generation suppression across compact, tree, fork, new, resume, reload, and shutdown
- `advisor loop`: a nested `AgentSession` that calls investigative tools and emits advice through a custom tool

## Layout

- `src/index.ts`: extension entry, event hooks, and the `/advisor-spike` commands
- `src/trace.ts`: redacted JSONL trace writer
- `src/reviewer-session.ts`: constrained nested `AgentSession`
- `src/probe-tools.ts`: cancellable slow tool, immediate sibling, and echo tool

## Prerequisites

- Pi 0.84.2 (the pinned version this spike records)
- An authenticated provider and model, since the reviewer reuses the primary session's auth

## Setup

Lifecycle probes need `/reload`, so they run in a temporary trusted scratch project with the extension under `.pi/extensions/`. The other five probes run with `pi -e`.

1. `mkdir -p /tmp/advisor-spike-scratch/.pi/extensions`
2. `cp spike/src/*.ts /tmp/advisor-spike-scratch/.pi/extensions/`
3. `cd /tmp/advisor-spike-scratch && pi`
4. Trust the project when prompted, then run `/advisor-spike start`

For the `pi -e` probes, run from the scratch project:

```bash
pi -e /Users/chris/projects/pi-advisor/spike/src/index.ts
```

## Scenarios

Each scenario names the exact prompt and the expected pass signal.

### 1. Context (passive)

Send any normal prompt, then run `/advisor-spike run-scenario context`. The trace records which of `message_start`, `message_end`, `before_provider_request`, and `before_agent_start` expose transcript text versus reasoning blocks.

### 2. Concurrency

Prompt: "Call `spike_slow` with `ms=4000`, then call `spike_immediate`."

The extension dispatches a detached reviewer turn when `spike_slow` starts. Pass signal: `spike_immediate` completes before the reviewer settles, across repeated runs, and its completion time is unaffected.

### 3. Delivery

Run `/advisor-spike run-scenario delivery`, send any follow-up prompt, then run `/advisor-spike report`.

Pass signal: the steer marker appears in `before_provider_request` or `before_agent_start`, while the aside and preserve markers do not.

### 4. Abort

Two prompts, run separately and repeated:

- "Call `spike_slow` with `abortAfterMs=1000` and `ms=8000`." Pass signal: the tool reports `aborted=true` in the trace, across at least two runs.
- "Call `spike_slow` with `ms=4000`." The extension queues a steer message while the tool runs. Pass signal: the tool completes the full `4000ms` (steer did not abort it), across at least one run.

Known finding: `ctx.abort()` is context-scoped, not tool-scoped. Two concurrent `spike_slow` calls with different `abortAfterMs` deadlines both abort at the earliest deadline, so per-tool cancellation is not available through the public API. This is a spike result, not a spike bug.

### 5. Lifecycle

Run `/compact`, a `/tree` navigation, a fork, a resume, `/reload`, and a new session while a reviewer turn is in flight. Then run `/advisor-spike report`. Re-run `/advisor-spike start` after `/reload` or a new session, since extension state does not survive either; grades persist through the `results.json` file, so the report still accumulates.

Pass signal: late results from an old generation never emit advice, the epoch bumps on every history rewrite, and no crash or stale context appears.

### 6. Advisor loop

Run `/advisor-spike run-scenario advisor-loop`.

Pass signal: the nested reviewer calls an investigative tool and emits at least one piece of advice, with its own usage and cost reported.

## Trace location

Traces write to `.pi-advisor-spike/` under the current directory, or to `PI_ADVISOR_SPIKE_DIR` when it is set. Raw reasoning and tool content are never written; content-bearing values become truncated sha256 hashes.

## Decision rule

Watchdog GO requires `context`, `concurrency`, `lifecycle` (stale suppression), and `advisor loop` all `VERIFIED` or `CONDITIONAL`. Steering parity (in-flight blocker abort) is marked `BLOCKED`/upstream unless `ctx.abort()` composition is reliably repeatable. Manual-advisor feasibility is assessed independently and is never blocked by steering parity.
