import {
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai/compat";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";

/**
 * Constrained nested reviewer session. It reuses the primary session's model
 * and auth, but loads no extensions, skills, prompts, themes, or context files
 * so it can't recursively pull the spike back in. It gets an explicit built-in
 * allowlist plus a custom `advise` tool, and lives in-memory only.
 *
 * The reviewer is mechanically bounded: a wall-clock timeout aborts the run,
 * and a tool-call counter aborts once the reviewer exceeds its cap. The system
 * prompt restates these limits but is not the enforcement mechanism.
 */

export type Severity = "nit" | "concern" | "blocker";

export interface Advice {
  note: string;
  severity: Severity;
  ts: number;
}

export interface ReviewerOptions {
  model?: Model<any>;
  thinkingLevel?: ThinkingLevel;
  timeoutMs?: number;
  maxToolCalls?: number;
  maxAdvice?: number;
}

export interface ReviewerHandle {
  session: AgentSession;
  advice: Advice[];
  prompt(text: string, opts?: { timeoutMs?: number }): Promise<void>;
  abort(): Promise<void>;
  dispose(): Promise<void>;
}

const REVIEWER_SYSTEM_PROMPT = [
  "You are the spike reviewer shadow agent.",
  "You review the primary session and emit advice via the `advise` tool only.",
  "You may use `read` and `bash` to investigate, and must stop after at most three tool calls.",
  "Emit at most one piece of advice per turn.",
].join("\n");

export async function startReviewerSession(
  opts: ReviewerOptions,
): Promise<ReviewerHandle> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const maxToolCalls = opts.maxToolCalls ?? 3;
  const maxAdvice = opts.maxAdvice ?? 1;

  const advice: Advice[] = [];
  const toolCalls = { count: 0 };

  const adviseTool = defineTool({
    name: "advise",
    label: "Advise",
    description:
      "Emit a piece of advice about the primary session at one severity: nit, concern, or blocker.",
    parameters: Type.Object({
      note: Type.String({ description: "The advice text" }),
      severity: Type.Enum({ nit: "nit", concern: "concern", blocker: "blocker" }),
    }),
    async execute(_toolCallId, params) {
      if (advice.length >= maxAdvice) {
        return {
          content: [
            { type: "text", text: "advice cap reached; stop now" },
          ],
          details: { refused: true },
        };
      }
      advice.push({
        note: params.note,
        severity: params.severity as Severity,
        ts: Date.now(),
      });
      return {
        content: [
          { type: "text", text: `advice recorded at severity ${params.severity}` },
        ],
        details: { refused: false },
      };
    },
  });

  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: REVIEWER_SYSTEM_PROMPT,
  });
  await loader.reload();

  const { session } = await createAgentSession({
    model: opts.model,
    thinkingLevel: opts.thinkingLevel,
    tools: ["read", "bash"],
    customTools: [adviseTool],
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(),
    settingsManager: SettingsManager.inMemory(),
  });

  // Mechanical tool-call cap: abort once the reviewer exceeds the limit.
  session.agent.subscribe((event) => {
    if (event.type !== "tool_execution_start") return;
    toolCalls.count += 1;
    if (toolCalls.count > maxToolCalls) {
      session.abort().catch(() => {});
    }
  });

  const boundedPrompt = async (
    text: string,
    promptOpts?: { timeoutMs?: number },
  ): Promise<void> => {
    const limit = promptOpts?.timeoutMs ?? timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        session.abort().catch(() => {});
        reject(new Error(`reviewer timed out after ${limit}ms`));
      }, limit);
    });
    try {
      await Promise.race([session.prompt(text), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const abort = async (): Promise<void> => {
    await session.abort().catch(() => {});
  };

  const dispose = async (): Promise<void> => {
    // Abort first so an in-flight provider call can't survive teardown.
    await session.abort().catch(() => {});
    session.dispose();
  };

  return { session, advice, prompt: boundedPrompt, abort, dispose };
}
