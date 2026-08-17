import {
  defineTool,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { abortableSleep, type TraceWriter } from "./trace";

/**
 * Custom probe tools registered into the primary session. They exist only to
 * give the probes deterministic, timestamped work the LLM can invoke.
 */

export type ProbeGrade = "VERIFIED" | "CONDITIONAL" | "BLOCKED";

export interface SpikeRuntime {
  trace: TraceWriter | null;
  recordProbe(probe: string, grade: ProbeGrade, evidence: unknown): void;
}

function textResult(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text }], details };
}

export function defineProbeTools(runtime: SpikeRuntime): ToolDefinition[] {
  /**
   * Blocks for `ms` milliseconds and reports whether its signal aborted
   * mid-sleep. Pass `abortAfterMs` to make the tool call `ctx.abort()` on
   * itself after a delay, which is how the abort probe tests in-flight
   * cancellation without the agent choosing to abort.
   *
   * `ctx.abort()` is context-scoped, not tool-scoped: when two of these run
   * concurrently with different deadlines, the earliest one cancels both. The
   * spike records that as a finding rather than treating per-tool abort as
   * available.
   */
  const slowTool = defineTool({
    name: "spike_slow",
    label: "Spike slow tool",
    description:
      "Blocks for a configurable number of milliseconds and reports whether it was aborted. Set abortAfterMs to abort the agent mid-run after a delay.",
    parameters: Type.Object({
      ms: Type.Optional(
        Type.Number({ description: "Milliseconds to block (default 3000)" }),
      ),
      abortAfterMs: Type.Optional(
        Type.Number({
          description:
            "If set, calls ctx.abort() after this many milliseconds to test in-flight cancellation",
        }),
      ),
    }),
    executionMode: "parallel",
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      const ms = params.ms ?? 3000;
      const start = Date.now();
      runtime.trace?.log("abort", "slow_start", {
        toolCallId,
        ms,
        abortAfterMs: params.abortAfterMs ?? null,
      });

      let abortTimer: ReturnType<typeof setTimeout> | undefined;
      if (params.abortAfterMs != null) {
        abortTimer = setTimeout(() => {
          runtime.trace?.log("abort", "calling_ctx_abort", {
            toolCallId,
            at: Date.now(),
          });
          ctx.abort();
        }, params.abortAfterMs);
      }

      const { sleptMs, aborted } = await abortableSleep(ms, signal);

      if (abortTimer) clearTimeout(abortTimer);
      runtime.trace?.log("abort", "slow_end", {
        toolCallId,
        sleptMs,
        aborted,
        signalAborted: signal?.aborted ?? false,
      });
      return textResult(
        aborted
          ? `spike_slow aborted after ${sleptMs}ms of a requested ${ms}ms`
          : `spike_slow completed ${sleptMs}ms`,
        { sleptMs, aborted },
      );
    },
  });

  /** Completes immediately; proves a sibling tool is not delayed. */
  const immediateTool = defineTool({
    name: "spike_immediate",
    label: "Spike immediate tool",
    description:
      "Returns immediately with a timestamp, to prove sibling tools are not delayed by in-flight reviewer work.",
    parameters: Type.Object({}),
    executionMode: "parallel",
    async execute(toolCallId) {
      const at = Date.now();
      runtime.trace?.log("concurrency", "immediate", { toolCallId, at });
      return textResult(`spike_immediate completed at ${at}`, { at });
    },
  });

  /** Echoes its input; proves a custom tool call is capturable in the reviewer loop. */
  const echoTool = defineTool({
    name: "spike_echo",
    label: "Spike echo tool",
    description:
      "Returns the text you pass, so the advisor-loop probe can confirm custom tool invocation is captured.",
    parameters: Type.Object({
      text: Type.String({ description: "Text to echo back" }),
    }),
    async execute(toolCallId, params) {
      runtime.trace?.log("advisor_loop", "echo", {
        toolCallId,
        textLength: params.text.length,
      });
      return textResult(`echo: ${params.text}`);
    },
  });

  return [slowTool, immediateTool, echoTool];
}
