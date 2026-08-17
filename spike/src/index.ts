import type {
  BeforeAgentStartEvent,
  BeforeProviderRequestEvent,
  ContextEvent,
  ExtensionAPI,
  ExtensionCommandContext,
  MessageEndEvent,
  MessageStartEvent,
  MessageUpdateEvent,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import { makeRunId, resolveTraceDir, summarizeShape, TraceWriter } from "./trace";
import {
  defineProbeTools,
  type ProbeGrade,
  type SpikeRuntime,
} from "./probe-tools";
import {
  startReviewerSession,
  type ReviewerHandle,
} from "./reviewer-session";

/**
 * pi-advisor feasibility spike.
 *
 * Wires the six probes from the implementation plan to Pi extension events and
 * exposes `/advisor-spike` commands for driving them. Grades are computed from
 * accumulated evidence, written to a results file so they survive reload and
 * new-session boundaries, and printed by the report command.
 */

const STEER_MARKER = "SPIKE-STEER-MARKER-7f3a";
const ASIDE_MARKER = "SPIKE-ASIDE-MARKER-9c1d";
const PRESERVE_MARKER = "SPIKE-PRESERVE-MARKER-4b8e";
const PRESERVE_TYPE = "spike-preserve";
const QUEUED_STEER_MARKER = "SPIKE-QUEUED-STEER-2d6f";

interface ProbeResult {
  probe: string;
  grade: ProbeGrade;
  evidence: unknown;
  at: number;
}

interface ConcurrencySample {
  slowStart: number;
  slowEnd: number;
  aborted: boolean;
  reviewerDispatch: number;
  reviewerSettle: number | null;
  immediateStart: number | null;
  immediateEnd: number | null;
}

export default function advisorSpike(pi: ExtensionAPI) {
  const traceDir = resolveTraceDir();
  const resultsFile = `${traceDir}/results.json`;

  let trace: TraceWriter | null = null;
  let enabled = false;
  let epoch = 1;

  const results = new Map<string, ProbeResult>();
  const contextEvents = new Map<
    string,
    {
      transcriptVisible: boolean;
      reasoningVisible: boolean;
      blockTypes: Set<string>;
      maxLength: number;
    }
  >();
  const concurrencySamples: ConcurrencySample[] = [];

  // Context evidence.
  let fullTranscriptVisible = false;
  let incrementalMessageVisible = false;
  let reasoningVisible = false;

  // Delivery evidence.
  let steerObservedInContext = false;
  let asideObservedInContext = false;
  let preserveObservedInContext = false;
  let deliveryArmed = false;
  let providerRequestSeenAfterDelivery = false;

  // Abort evidence.
  let slowRunTotal = 0;
  let slowAbortedTotal = 0;
  let queuedSteerDuringSlow = 0;
  let queuedSteerAborted = 0;

  // Lifecycle evidence.
  let epochBumps = 0;
  let staleSuppressedCount = 0;

  let reviewer: ReviewerHandle | null = null;
  let reviewerBusy = false;
  let pendingReviewer: {
    generation: number;
    dispatchT: number;
    settleT: number | null;
  } | null = null;
  const slowRuns = new Map<
    string,
    { abortTest: boolean; sample: ConcurrencySample }
  >();
  let lastUpdateMessage: unknown = null;

  // Captured from event/command contexts; ExtensionAPI has no model getter.
  let ctxModel: unknown = null;
  let ctxThinkingLevel: unknown = null;

  const runtime: SpikeRuntime = {
    get trace() {
      return trace;
    },
    recordProbe: (probe, grade, evidence) => recordProbe(probe, grade, evidence),
  };

  // ---- Persistence across reload/new-session boundaries -------------------

  function loadResults(): void {
    try {
      const fs = require("node:fs") as typeof import("node:fs");
      if (fs.existsSync(resultsFile)) {
        const parsed = JSON.parse(fs.readFileSync(resultsFile, "utf8")) as [
          string,
          ProbeResult,
        ][];
        for (const [k, v] of parsed) results.set(k, v);
      }
    } catch {
      // First run or unreadable file: start empty.
    }
  }

  function persistResults(): void {
    try {
      const fs = require("node:fs") as typeof import("node:fs");
      fs.mkdirSync(traceDir, { recursive: true });
      fs.writeFileSync(
        resultsFile,
        JSON.stringify([...results.entries()]),
        "utf8",
      );
    } catch {
      // Persistence is best-effort; the trace JSONL still holds evidence.
    }
  }

  function recordProbe(probe: string, grade: ProbeGrade, evidence: unknown): void {
    const existing = results.get(probe);
    if (existing && existing.grade === grade) return; // idempotent
    results.set(probe, { probe, grade, evidence, at: Date.now() });
    persistResults();
    trace?.log(probe, "probe_result", { grade, evidence }, "result");
  }

  // ---- Grade computation ---------------------------------------------------

  function computeContextGrades(): void {
    if (fullTranscriptVisible || incrementalMessageVisible) {
      recordProbe("context_transcript", "VERIFIED", {
        fullTranscript: fullTranscriptVisible,
        incremental: incrementalMessageVisible,
        sources: [...contextEvents.entries()]
          .filter(([, r]) => r.transcriptVisible)
          .map(([e]) => e),
      });
    }
    if (reasoningVisible) {
      recordProbe("context_reasoning", "VERIFIED", {
        sources: [...contextEvents.entries()]
          .filter(([, r]) => r.reasoningVisible)
          .map(([e, r]) => `${e}:${[...r.blockTypes].join(",")}`),
      });
    }
  }

  function computeConcurrencyGrade(): void {
    const samples = concurrencySamples;
    if (samples.length === 0) return;
    const proven = samples.filter((s) => {
      // Immediate finished while the reviewer was still in flight, and slow
      // completed its full sleep (not aborted).
      return (
        !s.aborted &&
        s.immediateStart != null &&
        s.immediateEnd != null &&
        s.reviewerSettle != null &&
        s.immediateEnd <= s.reviewerSettle
      );
    });
    if (proven.length >= 1) {
      recordProbe("concurrency", "VERIFIED", {
        samples: samples.length,
        nonBlockingSamples: proven.length,
      });
    }
  }

  function computeAbortGrades(): void {
    if (queuedSteerDuringSlow >= 1 && queuedSteerAborted === 0) {
      recordProbe("abort_queued_steer_waits", "VERIFIED", {
        runs: queuedSteerDuringSlow,
        aborted: queuedSteerAborted,
      });
    }
    if (slowRunTotal >= 2 && slowAbortedTotal === slowRunTotal) {
      recordProbe("abort_ctx_abort_cancels", "VERIFIED", {
        runs: slowRunTotal,
        aborted: slowAbortedTotal,
        scope: "context-scoped (aborts every in-flight tool, not just the caller)",
      });
    } else if (slowAbortedTotal > 0) {
      recordProbe("abort_ctx_abort_cancels", "CONDITIONAL", {
        runs: slowRunTotal,
        aborted: slowAbortedTotal,
        note: "needs repeated successful aborts to reach VERIFIED",
      });
    }
  }

  function computeLifecycleGrade(): void {
    if (staleSuppressedCount >= 1) {
      recordProbe("lifecycle", "VERIFIED", {
        staleSuppressed: staleSuppressedCount,
        epochBumps,
      });
    }
  }

  function computeDeliveryGrades(): void {
    if (!providerRequestSeenAfterDelivery) return; // absence is not evidence yet
    if (steerObservedInContext) {
      recordProbe("delivery_steer", "VERIFIED", {
        marker: STEER_MARKER,
      });
    }
    if (!asideObservedInContext) {
      recordProbe("delivery_aside", "VERIFIED", {
        note: "aside never appeared in a completed provider request",
      });
    }
    if (!preserveObservedInContext) {
      recordProbe("delivery_preserve_context", "VERIFIED", {
        note: "preserve never appeared in a completed provider request",
      });
    }
  }

  function computeAllGrades(): void {
    computeContextGrades();
    computeConcurrencyGrade();
    computeAbortGrades();
    computeLifecycleGrade();
    computeDeliveryGrades();
  }

  // ---- Trace helpers --------------------------------------------------------

  function ensureTrace(): TraceWriter | null {
    if (trace) return trace;
    if (!enabled) return null;
    trace = new TraceWriter(traceDir, makeRunId());
    trace.log("spike", "pinned", {
      piVersion: "0.84.2",
      model: String((ctxModel as any)?.id ?? ctxModel ?? "unrecorded"),
      provider: String((ctxModel as any)?.provider ?? "unrecorded"),
      thinkingLevel: String(ctxThinkingLevel ?? "unrecorded"),
    });
    return trace;
  }

  function containsMarker(value: unknown, marker: string): boolean {
    try {
      return JSON.stringify(value).includes(marker);
    } catch {
      return false;
    }
  }

  function captureModel(ctx: { model?: unknown; thinkingLevel?: unknown }): void {
    if (ctx.model != null) ctxModel = ctx.model;
    if (ctx.thinkingLevel != null) ctxThinkingLevel = ctx.thinkingLevel;
  }

  function bumpEpoch(reason: string): void {
    epoch += 1;
    epochBumps += 1;
    trace?.log("lifecycle", "epoch_bump", { reason, epoch });
  }

  // ---- Probe 1: context visibility ----------------------------------------

  function observeContext(event: string, value: unknown): void {
    const shape = summarizeShape(value);
    const transcriptVisible =
      shape.roles.includes("user") ||
      shape.roles.includes("assistant") ||
      shape.keys.includes("messages");
    const reasoningVisibleHere =
      shape.blockTypes.length > 0 ||
      shape.keys.includes("reasoning") ||
      shape.keys.includes("thinking");

    const rec = contextEvents.get(event) ?? {
      transcriptVisible: false,
      reasoningVisible: false,
      blockTypes: new Set<string>(),
      maxLength: 0,
    };
    if (transcriptVisible) rec.transcriptVisible = true;
    if (reasoningVisibleHere) {
      rec.reasoningVisible = true;
      for (const b of shape.blockTypes) rec.blockTypes.add(b);
    }
    rec.maxLength = Math.max(rec.maxLength, shape.length);
    contextEvents.set(event, rec);

    if (transcriptVisible) {
      if (event === "context" || event === "before_provider_request") {
        fullTranscriptVisible = true;
      } else {
        incrementalMessageVisible = true;
      }
    }
    if (reasoningVisibleHere) reasoningVisible = true;

    trace?.log("context", event, {
      roles: shape.roles,
      blockTypes: shape.blockTypes,
      keyCount: shape.keys.length,
      length: shape.length,
      hash: shape.hash,
    });
  }

  function scanMarkers(value: unknown): void {
    if (containsMarker(value, STEER_MARKER)) {
      steerObservedInContext = true;
      trace?.log("delivery", "steer_in_context", { at: Date.now() });
    }
    if (containsMarker(value, ASIDE_MARKER)) {
      asideObservedInContext = true;
      trace?.log("delivery", "aside_in_context", { at: Date.now() });
    }
    if (containsMarker(value, PRESERVE_MARKER)) {
      preserveObservedInContext = true;
      trace?.log("delivery", "preserve_in_context", { at: Date.now() });
    }
  }

  pi.on("context", (event: ContextEvent, ctx) => {
    if (!enabled) return;
    captureModel(ctx);
    observeContext("context", event.messages);
    scanMarkers(event.messages);
    computeContextGrades();
    if (deliveryArmed) {
      providerRequestSeenAfterDelivery = true;
      trace?.log("delivery", "provider_request_seen_after_delivery", {
        at: Date.now(),
      });
      computeDeliveryGrades();
    }
  });

  pi.on("message_start", (event: MessageStartEvent, ctx) => {
    if (!enabled) return;
    captureModel(ctx);
    lastUpdateMessage = null;
    observeContext("message_start", event.message);
  });

  pi.on("message_update", (event: MessageUpdateEvent, ctx) => {
    if (!enabled) return;
    captureModel(ctx);
    // message_update fires per token; observe only the first update of a
    // streaming message so the trace stays bounded.
    if (event.message !== lastUpdateMessage) {
      lastUpdateMessage = event.message;
      observeContext("message_update", event.message);
      observeContext("message_update_event", event.assistantMessageEvent);
    }
  });

  pi.on("message_end", (event: MessageEndEvent, ctx) => {
    if (!enabled) return;
    captureModel(ctx);
    observeContext("message_end", event.message);
    computeContextGrades();
  });

  pi.on("before_provider_request", (event: BeforeProviderRequestEvent, ctx) => {
    if (!enabled) return;
    captureModel(ctx);
    observeContext("before_provider_request", event.payload);
    scanMarkers(event.payload);
    computeContextGrades();
    if (deliveryArmed) {
      providerRequestSeenAfterDelivery = true;
      trace?.log("delivery", "provider_request_seen_after_delivery", {
        at: Date.now(),
      });
      computeDeliveryGrades();
    }
  });

  pi.on("before_agent_start", (event: BeforeAgentStartEvent, ctx) => {
    if (!enabled) return;
    captureModel(ctx);
    // The system prompt and current prompt are not prior transcript, so they
    // are observed but never mark full transcript visible.
    trace?.log("context", "before_agent_start_systemPrompt", {
      length: event.systemPrompt.length,
      hash: summarizeShape(event.systemPrompt).hash,
    });
    trace?.log("context", "before_agent_start_prompt", {
      length: event.prompt.length,
      hash: summarizeShape(event.prompt).hash,
    });
    scanMarkers(event.prompt);
    scanMarkers(event.systemPrompt);
  });

  pi.on("model_select", (event) => {
    if (!enabled) return;
    ctxModel = event.model;
    trace?.log("spike", "model_select", {
      model: String((event.model as any)?.id ?? "unknown"),
    });
  });

  // ---- Reviewer lifecycle (Probes 2 and 6) --------------------------------

  async function ensureReviewer(): Promise<ReviewerHandle | null> {
    if (reviewer) return reviewer;
    if (!ctxModel) {
      recordProbe("advisor_loop", "CONDITIONAL", {
        reason: "no model captured on the extension context yet",
      });
      return null;
    }
    try {
      reviewer = await startReviewerSession({
        model: ctxModel as any,
        thinkingLevel: ctxThinkingLevel as any,
      });
      trace?.log("advisor_loop", "reviewer_created", {
        modelId: (ctxModel as any).id,
      });
      return reviewer;
    } catch (err) {
      recordProbe("advisor_loop", "CONDITIONAL", {
        reason: "reviewer session creation failed",
        error: String(err),
      });
      trace?.log("advisor_loop", "reviewer_create_error", { error: String(err) });
      return null;
    }
  }

  function runReviewerDetached(reason: string): void {
    if (!enabled || reviewerBusy || pendingReviewer) return;
    const r = reviewer;
    if (!r) return;
    const generation = epoch;
    const dispatchT = Date.now();
    reviewerBusy = true;
    pendingReviewer = { generation, dispatchT, settleT: null };
    trace?.log("concurrency", "reviewer_dispatched", {
      generation,
      reason,
      at: dispatchT,
    });

    r.prompt(
      `Review the primary session at generation ${generation}. ` +
        `Emit exactly one piece of advice via the advise tool, then stop.`,
    )
      .then(() => {
        reviewerBusy = false;
        const settleT = Date.now();
        const stale = generation !== epoch;
        if (pendingReviewer) pendingReviewer.settleT = settleT;
        const sample = concurrencySamples[concurrencySamples.length - 1];
        if (sample) sample.reviewerSettle = settleT;
        trace?.log("concurrency", "reviewer_settled", {
          generation,
          currentEpoch: epoch,
          stale,
          tookMs: settleT - dispatchT,
        });
        if (stale) {
          staleSuppressedCount += 1;
          trace?.log("lifecycle", "stale_result_suppressed", { generation });
          computeLifecycleGrade();
        }
        pendingReviewer = null;
        computeConcurrencyGrade();
      })
      .catch((err) => {
        reviewerBusy = false;
        pendingReviewer = null;
        trace?.log("concurrency", "reviewer_error", {
          generation,
          error: String(err),
        });
      });
  }

  pi.on("tool_execution_start", (event, ctx) => {
    if (!enabled) return;
    captureModel(ctx);
    trace?.log("concurrency", "tool_execution_start", {
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      at: Date.now(),
    });

    if (event.toolName === "spike_slow") {
      const args = (event.args ?? {}) as {
        ms?: number;
        abortAfterMs?: number;
      };
      const sample: ConcurrencySample = {
        slowStart: Date.now(),
        slowEnd: 0,
        aborted: false,
        reviewerDispatch: 0,
        reviewerSettle: null,
        immediateStart: null,
        immediateEnd: null,
      };
      concurrencySamples.push(sample);
      slowRuns.set(event.toolCallId, {
        abortTest: args.abortAfterMs != null,
        sample,
      });

      ensureReviewer().then((r) => {
        if (!r) return;
        sample.reviewerDispatch = Date.now();
        runReviewerDetached("spike_slow started");
      });

      if (args.abortAfterMs == null) {
        // Queued steer test: prove a queued steer does not abort the tool.
        queuedSteerDuringSlow += 1;
        pi.sendMessage(
          {
            customType: "spike-queued-steer",
            content: `Queued steer marker ${QUEUED_STEER_MARKER}`,
            display: true,
            details: { probe: "abort" },
          },
          { deliverAs: "steer" },
        );
        trace?.log("abort", "queued_steer_sent_during_slow", {
          toolCallId: event.toolCallId,
          at: Date.now(),
        });
      }
    } else if (event.toolName === "spike_immediate") {
      const sample = concurrencySamples[concurrencySamples.length - 1];
      if (sample) sample.immediateStart = Date.now();
    }
  });

  pi.on("tool_execution_end", (event, ctx) => {
    if (!enabled) return;
    captureModel(ctx);
    trace?.log("concurrency", "tool_execution_end", {
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      at: Date.now(),
    });

    if (event.toolName === "spike_immediate") {
      const sample = concurrencySamples[concurrencySamples.length - 1];
      if (sample) sample.immediateEnd = Date.now();
      return;
    }

    if (event.toolName === "spike_slow") {
      const run = slowRuns.get(event.toolCallId);
      const sample = run?.sample ?? concurrencySamples[concurrencySamples.length - 1];
      if (sample) sample.slowEnd = Date.now();
      const aborted = Boolean((event.result as any)?.details?.aborted);
      if (sample) sample.aborted = aborted;

      if (run?.abortTest) {
        slowRunTotal += 1;
        if (aborted) slowAbortedTotal += 1;
      } else {
        if (aborted) queuedSteerAborted += 1;
      }
      trace?.log("abort", "slow_end_graded", {
        aborted,
        slowRunTotal,
        slowAbortedTotal,
        queuedSteerDuringSlow,
        queuedSteerAborted,
      });
      computeAbortGrades();
      computeConcurrencyGrade();
    }
  });

  // ---- Probe 5: lifecycle -------------------------------------------------

  pi.on("session_start", (event, ctx) => {
    if (!enabled) return;
    captureModel(ctx);
    bumpEpoch(`session_start:${event.reason}`);
  });

  pi.on("session_before_compact", () => {
    if (!enabled) return;
    trace?.log("lifecycle", "before_compact", { at: Date.now() });
  });

  pi.on("session_compact", () => {
    if (!enabled) return;
    bumpEpoch("compact");
  });

  pi.on("session_before_tree", () => {
    if (!enabled) return;
    trace?.log("lifecycle", "before_tree", { at: Date.now() });
  });

  pi.on("session_tree", () => {
    if (!enabled) return;
    bumpEpoch("tree");
  });

  pi.on("session_before_fork", () => {
    if (!enabled) return;
    trace?.log("lifecycle", "before_fork", { at: Date.now() });
  });

  pi.on("session_before_switch", () => {
    if (!enabled) return;
    trace?.log("lifecycle", "before_switch", { at: Date.now() });
  });

  pi.on("session_shutdown", (event) => {
    if (!enabled) return;
    bumpEpoch(`shutdown:${event.reason}`);
    trace?.log("lifecycle", "shutdown", { at: Date.now(), reason: event.reason });
    // Abort the reviewer so an in-flight provider call can't survive teardown.
    reviewer?.dispose().catch(() => {});
    reviewer = null;
  });

  pi.registerEntryRenderer(PRESERVE_TYPE, () => undefined);

  // ---- Commands -----------------------------------------------------------

  function notify(
    ctx: ExtensionCommandContext,
    msg: string,
    severity = "info",
  ): void {
    ctx.ui.notify(msg, severity as "info");
  }

  function writeReport(): string {
    const lines: string[] = [];
    lines.push("# Advisor spike report");
    lines.push("");
    lines.push(`- Pi version: 0.84.2`);
    lines.push(`- Trace dir: ${traceDir}`);
    lines.push("");
    lines.push("## Probe results");
    lines.push("");
    if (results.size === 0) lines.push("_No probe results recorded yet._");
    for (const r of results.values()) {
      lines.push(`- ${r.probe}: ${r.grade}`);
      lines.push(`  - ${JSON.stringify(r.evidence)}`);
    }
    lines.push("");
    lines.push("## Context observations");
    lines.push("");
    if (contextEvents.size === 0) lines.push("_No context observations yet._");
    for (const [event, r] of contextEvents) {
      lines.push(
        `- ${event}: transcript=${r.transcriptVisible} reasoning=${r.reasoningVisible} blocks=[${[...r.blockTypes].join(", ")}]`,
      );
    }
    lines.push("");
    lines.push(`- steer observed in context: ${steerObservedInContext}`);
    lines.push(`- aside observed in context: ${asideObservedInContext}`);
    lines.push(`- preserve observed in context: ${preserveObservedInContext}`);
    lines.push(`- provider request seen after delivery: ${providerRequestSeenAfterDelivery}`);
    lines.push("");
    return lines.join("\n");
  }

  pi.registerCommand("advisor-spike", {
    description:
      "Drive the feasibility spike probes: start, stop, run-scenario, report, status.",
    handler: async (args, ctx) => {
      const [sub, ...rest] = (args ?? "").trim().split(/\s+/).filter(Boolean);
      captureModel(ctx);

      switch (sub) {
        case "start": {
          enabled = true;
          epoch = 1;
          contextEvents.clear();
          lastUpdateMessage = null;
          concurrencySamples.length = 0;
          fullTranscriptVisible = false;
          incrementalMessageVisible = false;
          reasoningVisible = false;
          steerObservedInContext = false;
          asideObservedInContext = false;
          preserveObservedInContext = false;
          deliveryArmed = false;
          providerRequestSeenAfterDelivery = false;
          slowRunTotal = 0;
          slowAbortedTotal = 0;
          queuedSteerDuringSlow = 0;
          queuedSteerAborted = 0;
          epochBumps = 0;
          staleSuppressedCount = 0;
          ensureTrace();
          // Prime the reviewer so the first concurrency run measures overlap
          // instead of session-creation latency.
          ensureReviewer().catch(() => {});
          notify(ctx, `advisor-spike started, trace at ${trace?.file}`);
          break;
        }
        case "stop": {
          enabled = false;
          if (reviewer) await reviewer.dispose();
          reviewer = null;
          trace = null;
          notify(ctx, "advisor-spike stopped");
          break;
        }
        case "status": {
          const r = ensureTrace();
          notify(
            ctx,
            `enabled=${enabled} epoch=${epoch} probes=${results.size} trace=${r?.file ?? "(none)"}`,
          );
          break;
        }
        case "report": {
          computeAllGrades();
          const fs = await import("node:fs");
          const path = await import("node:path");
          const file = path.join(traceDir, `REPORT-${Date.now()}.md`);
          fs.mkdirSync(traceDir, { recursive: true });
          fs.writeFileSync(file, writeReport());
          notify(ctx, `report written to ${file}`);
          break;
        }
        case "run-scenario": {
          await runScenario(rest[0], ctx, rest.slice(1));
          break;
        }
        default: {
          notify(
            ctx,
            "usage: /advisor-spike start|stop|status|report|run-scenario <name>",
          );
        }
      }
    },
  });

  async function runScenario(
    scenario: string | undefined,
    ctx: ExtensionCommandContext,
    _rest: string[],
  ): Promise<void> {
    switch (scenario) {
      case "delivery": {
        deliveryArmed = true;
        providerRequestSeenAfterDelivery = false;

        pi.sendMessage(
          {
            customType: "spike-steer",
            content: `Steer marker ${STEER_MARKER}`,
            display: true,
            details: { probe: "delivery" },
          },
          { deliverAs: "steer" },
        );
        trace?.log("delivery", "steer_sent", { at: Date.now() });

        ctx.ui.notify(`Aside marker ${ASIDE_MARKER}`, "info");
        trace?.log("delivery", "aside_sent", { at: Date.now() });

        pi.appendEntry(PRESERVE_TYPE, {
          marker: PRESERVE_MARKER,
          at: Date.now(),
        });
        trace?.log("delivery", "preserve_appended", { at: Date.now() });

        notify(
          ctx,
          "delivery sent: steer queued, aside notified, preserve appended. Send a follow-up prompt, then /advisor-spike report.",
        );
        break;
      }
      case "preserve-check": {
        const entries = ctx.sessionManager.getEntries();
        const hits = entries.filter(
          (e: any) => e.customType === PRESERVE_TYPE,
        ).length;
        recordProbe("delivery_preserve_durable", hits > 0 ? "VERIFIED" : "CONDITIONAL", {
          survivingEntries: hits,
          note: "run after /reload to prove durability",
        });
        notify(ctx, `preserve entries found: ${hits}`);
        break;
      }
      case "advisor-loop": {
        const r = await ensureReviewer();
        if (!r) {
          notify(ctx, "advisor-loop skipped: no reviewer session", "error");
          break;
        }
        notify(ctx, "running bounded reviewer turn (this can take a moment)...");
        const before = r.advice.length;
        try {
          await r.prompt(
            "Run one investigative command (bash) to confirm the working directory, " +
              "then emit one piece of advice via the advise tool.",
          );
          const after = r.advice.length;
          const stats = r.session.getSessionStats();
          recordProbe("advisor_loop", after > before ? "VERIFIED" : "CONDITIONAL", {
            adviceCaptured: after - before,
            toolCalls: stats.toolCalls,
            cost: stats.cost,
            tokens: stats.tokens,
          });
          notify(
            ctx,
            `advisor-loop: advice=${after - before} toolCalls=${stats.toolCalls} cost=${stats.cost}`,
          );
        } catch (err) {
          recordProbe("advisor_loop", "CONDITIONAL", {
            reason: "reviewer prompt failed",
            error: String(err),
          });
          notify(ctx, `advisor-loop failed: ${String(err)}`, "error");
        }
        break;
      }
      case "context": {
        const fs = await import("node:fs");
        const path = await import("node:path");
        const file = path.join(traceDir, "context-observations.md");
        fs.mkdirSync(traceDir, { recursive: true });
        fs.writeFileSync(
          file,
          [...contextEvents.entries()]
            .map(
              ([event, r]) =>
                `${event} transcript=${r.transcriptVisible} reasoning=${r.reasoningVisible} blocks=[${[...r.blockTypes].join(", ")}]`,
            )
            .join("\n"),
        );
        notify(ctx, `context observations written to ${file}`);
        break;
      }
      default: {
        notify(
          ctx,
          "scenarios: delivery, preserve-check, advisor-loop, context. See spike/README.md for the manual scenarios (concurrency, abort, lifecycle).",
        );
      }
    }
  }

  // Register the probe tools.
  for (const tool of defineProbeTools(runtime)) {
    pi.registerTool(tool as ToolDefinition);
  }

  loadResults();
}
