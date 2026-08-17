# Feasibility spike report

Filled during the run. Static findings below are confirmed against Pi 0.84.2 docs/types and the Oh My Pi 17.3.0 advisor source.

## Validation status

- `tsc --noEmit`: clean
- Jiti factory smoke test: loads, registers 17 hooks, 3 tools, 1 command, 1 renderer
- Real `pi -p` load smoke test: extension loads in a live session, model responds
- Six interactive scenarios: pending (need a TUI session to run commands, `/reload`, `/compact`, fork, resume)

## Pinned environment

| Field | Value |
|-------|-------|
| Pi version | 0.84.2 |
| Provider | (record during run) |
| Model | (record during run) |
| Run id | (record during run) |

## Definitions

"Advisor," "steering," and "blocking" mean different things across the three systems this spike compares, so each term is pinned here before the findings use it.

- **Manual `advisor()`**: the synchronous zero-parameter escalation tool the primary agent calls and waits on. It returns a result envelope (`details.advisorModel` on success, `details.errorMessage` on failure) and never aborts or steers the primary turn. This is the M2 compatibility target.
- **Public-Pi steering**: `AgentSession.steer()` and `sendMessage({ deliverAs: "steer" })`, drained by `getSteeringMessages()` and injected at the next tool-batch boundary in the same run. It changes the agent's course; it does not preempt the running batch.
- **`tool_call` policy blocking**: a synchronous pre-execution gate that fires before a tool runs and returns `{ block: true, reason?, terminate? }`. It prevents a tool from executing; it is not model steering and carries no reviewer reasoning.
- **OMP `blocker` interruption**: the `@oh-my-pi` fork-level capability that aborts an in-flight interruptible tool, lets a non-interruptible tool settle, skips pending calls, and injects the advisory at the next loop boundary. It is the only one of the four that stops work already in flight.

## Static findings

- Pi has no interrupting-steer primitive, and this is now confirmed at the agent-core level. Pi-core's `getSteeringMessages` (`@earendil-works/pi-agent-core@0.84.2` `dist/types.d.ts`) injects steering messages only "after the current assistant turn finishes executing its tool calls," and states explicitly that "tool calls from the current assistant message are not skipped." There is no `interruptMode`, `hasSteeringMessages`, `steeringSignal`, `SteeringQueueState`, `interruptible`, or `getAsideMessages` in Pi-core. `ctx.abort()` is the only abort, and it aborts the whole run without injecting a message.
- Steering injection is real mid-run steering, even though it lands after the batch. `@earendil-works/pi-agent-core@0.84.2/dist/agent-loop.js` runs an inner loop `while (hasMoreToolCalls || pendingMessages.length > 0)`, drains `getSteeringMessages()` at the end of each turn (line 160), and on the next iteration injects the drained messages into `currentContext.messages` before streaming the next assistant response (the "inject before next assistant response" block, lines 95 through 103). The run continues with no user resume. What it does not do is abort the batch already executing or skip the calls queued in it.
- OMP adds the interrupting-steer layer as a fork of the agent core. `@oh-my-pi/pi-agent-core@17.3.0` adds `AgentLoopConfig.interruptMode: "immediate" | "wait"` (default `"immediate"`), a `hasSteeringMessages()` poll run after each tool execution to "skip the remaining tool calls in the batch," a `getSteeringMessages()` injection boundary, a cooperative `steeringSignal` on the tool context, and a non-interrupting `getAsideMessages()` channel. None of these exist in Pi-core.
- OMP's three channels map imperfectly. OMP `aside` rides `getAsideMessages()` (non-interrupting, polled between requests). OMP `preserve` is a durable TUI card that never enters LLM context. OMP `steer` (concern/blocker) is `sendCustomMessage({ deliverAs: "steer", triggerTurn: true })`, which enqueues a steering message and, under `interruptMode: "immediate"`, interrupts the active batch so the advisory lands at the next loop boundary and the run continues without user intervention. This is the "interject into the turn and steer" behavior, and it is a fork-level capability.
- Pre-execution policy blocking is a separate capability from steering. The `tool_call` event fires after `tool_execution_start` and before the tool runs, and its handler returns `{ block: true, reason?, terminate? }` to prevent execution (`@earendil-works/pi-coding-agent@0.84.2/docs/extensions.md`, Tool Events, and `dist/core/extensions/types.d.ts`, `ToolCallEventResult`). It is synchronous and carries no reviewer reasoning, because an asynchronous reviewer cannot reliably deliver a decision before execution without making every tool call wait.
- Reasoning accessibility is provider/model-dependent. The spike records only presence, block type, length, and hash, never raw reasoning or tool payloads.
- A tools-enabled reviewer loop is possible in principle via `createAgentSession({ model, tools, sessionManager: SessionManager.inMemory(), resourceLoader: <empty> })`. It must use an empty loader to avoid recursively loading the spike, and it must be disposed.

## Findings

- **`ctx.abort()` is context-scoped, not tool-scoped.** When two `spike_slow` calls run concurrently with different `abortAfterMs` deadlines, the earliest abort cancels both and both report the first deadline. Deterministic repro:

  ```
  spike_slow(ms=6000, abortAfterMs=1000)
  spike_slow(ms=6000, abortAfterMs=2500)
  ```

  Expected: first aborts at ~1000 ms, second at ~2500 ms. Actual (twice): both aborted at ~1001 ms. Sequential execution is unaffected; a follow-up `spike_immediate` in the same turn still returns normally after a single-tool abort. So `ctx.abort()` aborts the shared agent/run context, which means a watchdog can abort the whole primary turn but cannot cancel one tool in isolation. Per-tool cancellation is not available through the public extension API.

- **OMP's blocking is not a run-level abort.** It uses abort signals internally, but it never tears down the run or waits for the user. When a `concern`/`blocker` arrives, `#routeAdvice` sends `sendCustomMessage({ deliverAs: "steer", triggerTurn: true })`, and the forked loop's `interruptMode: "immediate"` plus `hasSteeringMessages()` poll detects the steer while the batch is active. The fork then distinguishes `interruptible` tools from ordinary tools: an in-flight interruptible tool can have its tool-specific signal aborted, a non-interruptible tool is allowed to settle but also receives a cooperative `steeringSignal`, and calls that haven't started are skipped. It synthesizes tool results where needed so the provider's tool-call/result history stays valid, injects the `<advisory>` block at the next loop boundary, and gives the agent another LLM step within the ongoing operation, with no run teardown and no user resume. Upstream pi's `getSteeringMessages()` runs only after the batch finishes and never skips pending calls, so none of this is reachable from a public extension.

- **Go/no-go: steering parity is BLOCKED for a public extension.** OMP's advisor blocking is not a session-level abort; it relies on enhancements in OMP's fork of `pi-agent-core` that let queued steering interrupt an active tool batch, abort interruptible in-flight tools, allow non-interruptible work to settle, skip pending calls, inject the advisory at the next loop boundary, and continue the operation without user intervention. Upstream pi intentionally queues steering until the entire current tool-call batch completes and exposes no equivalent immediate-interruption primitive to extensions. Exact parity therefore requires a core patch/fork or an upstream implementation; `ctx.abort()` is only a behavioral approximation because it terminates the active operation rather than steering it in place.

## Capability matrix

| Capability | Grade | Evidence |
|------------|-------|----------|
| Context (transcript) | (pending) | |
| Context (reasoning) | (pending) | |
| Concurrency (non-blocking) | (pending) | |
| Delivery (steer reaches context) | (pending) | |
| Delivery (aside stays out of context) | (pending) | |
| Delivery (preserve survives reload, stays out of context) | (pending) | |
| Abort (queued steer waits) | (pending) | |
| Abort (ctx.abort cancels in-flight) | (pending) | |
| Lifecycle (stale-generation suppression) | (pending) | |
| Advisor loop (nested tools + advise) | (pending) | |

## Decision

Graded on the source-confirmed evidence only, since the live probes still read `(pending)` in the matrix above.

- **Steering transport: VERIFIED / GO.** A reviewer injects advice at the next tool-batch boundary in the same run through `deliverAs: "steer"` (`@earendil-works/pi-agent-core@0.84.2/dist/agent-loop.js`, lines 88 through 103 and 160). The model sees it with no user resume, and the active batch is not aborted.
- **In-flight blocking parity: BLOCKED / fork-gated.** No public primitive aborts an in-flight tool and injects an advisory. `ctx.abort()` terminates the whole run without injecting, and steering waits for the batch. Exact parity needs the `CTristan/pi` fork or an upstream implementation.
- **Full watchdog vertical slice: CONDITIONAL.** Context visibility, non-blocking reviewer concurrency, stale-generation lifecycle suppression, and the nested tools-enabled reviewer loop are each plausible from the API but stay `(pending)` until the live scenarios run.
- **Manual advisor: feasible.** The synchronous `advisor()` tool never needs abort or a shadow loop, so it is unaffected by steering parity.

The plan that follows these findings lives in `../PLAN.md`.
