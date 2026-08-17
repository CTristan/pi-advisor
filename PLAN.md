# Implementation plan

Steering-first on public Pi, with in-flight blocking parity gated on the `CTristan/pi` fork. The findings behind this plan live in `spike/REPORT.md`; its capability matrix is the contract each milestone checks against. This plan updates GitHub issue #1's milestone 3 (single-watchdog vertical slice) and milestone 5 (parity phases) to the steering-first split, and leaves milestones 1, 2, and 4 unchanged.

## Decision

- Build the watchdog now with advisory steering and a separate pre-execution policy gate, because both work on Pi 0.84.2 today.
- Route `nit` and `concern` through `deliverAs: "steer"`, which injects at the next tool-batch boundary in the same run and does not abort the active batch.
- Do not ship a `blocker` that claims to prevent or abort in-flight work. If the `blocker` label stays for schema compatibility, it is urgent steer with degraded-capability telemetry, never prevention.
- Keep the optional `tool_call` policy gate in its own module and config surface, because it is a synchronous pre-execution gate, not reviewer steering.
- Treat in-flight interruption as fork-backed parity (M5), not an M3 deliverable.

## Milestones

### M1: close the spike

Run the six interactive scenarios in `spike/README.md` against the pinned Pi 0.84.2 and fill every `(pending)` cell in the `spike/REPORT.md` capability matrix. Grade each cell `VERIFIED`, `CONDITIONAL`, or `BLOCKED`, and record the provider, model, and run id.

Exit gate: the go/no-go lines in `spike/REPORT.md` stop reading `(pending)`. Steering transport stays `VERIFIED`, blocking parity stays `BLOCKED`, and the full vertical slice resolves to `GO` or `NO-GO` from the live evidence.

### M2: manual compatibility

Extract `@juicesharp/rpiv-advisor` (the `advisor()` tool and `/advisor` command) and `@juicesharp/rpiv-config` with history, rebrand them under this package, port the upstream vitest suite, and migrate config.

Exit gate: the manual `advisor()` tool keeps its result envelope, `details.advisorModel` on success and `details.errorMessage` on failure, and the `/advisor` picker works unchanged.

### M3: steering-first watchdog

One persistent watchdog reviews the primary session through an append-only incremental transcript and emits `nit` and `concern` advice, routing it through `deliverAs: "steer"`. The slice also includes WIP withholding, duplicate and noise suppression, runtime status, separate usage and cost tracking, lifecycle resets, and bounded failures, with `onReviewerError: allow | block | ask` and `/advisor status|enable|disable`.

The optional `tool_call` policy gate ships as its own module and config surface. It never feeds the reviewer's advice routing.

Exit gate: the acceptance tests in the section below pass.

### M4: cutover

Remove `@juicesharp/rpiv-advisor`, install this repository as the package, and verify the manual envelope and `/advisor`.

### M5: fork-backed blocking parity and remaining parity phases

On the `CTristan/pi` fork, port `interruptMode`, `hasSteeringMessages`, `steeringSignal`, and interruptible-tool abort from `@oh-my-pi/pi-agent-core@17.3.0`, then wire the `blocker` severity to real in-flight interruption. After that, the remaining parity phases land in order: multi-advisor roster, advisor tools and approval wrapping, quarantine, transcript inspection, fallback/refusal/quota states, steering edge cases, and subagent advisors.

## Acceptance criteria and tests

Each line names the behavior and the test that locks it.

- **Steering reaches the next assistant step in the same run.** A delivery marker appears in `before_provider_request` after `deliverAs: "steer"`, with no user resume.
- **The active batch is not aborted.** A long tool completes its full duration while steering is queued.
- **Manual envelope compatibility.** `advisor()` returns `details.advisorModel` on success and `details.errorMessage` on failure, matching the upstream contract.
- **Transcript deltas.** Incremental delivery renders only the appended span, never the full transcript.
- **Dedup and WIP suppression.** The emission guard suppresses repeated advice and advice against an uncommitted work-in-progress.
- **Lifecycle generations.** A stale reviewer generation cannot emit advice after compact, tree, fork, resume, reload, or shutdown, and the cursor resets after each history rewrite.
- **Reviewer error policy.** Each of `allow`, `block`, and `ask` behaves as configured when the reviewer fails.
- **Policy-gate independence.** The `tool_call` gate blocks a tool before execution and never appears in LLM context.

## Dependencies

- In-flight blocking parity depends on the `CTristan/pi` fork (the "forked pi for Containment Loop" initiative). M1 through M4 do not.
