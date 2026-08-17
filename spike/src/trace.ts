import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Redacted JSONL event/timing trace for the feasibility spike.
 *
 * Raw reasoning, tool content, and message bodies are never written. Values
 * under sensitive keys become a truncated sha256 hash, and long strings hash
 * the same way so a stray payload can't leak. Every record carries an
 * epoch-millisecond timestamp, which makes overlap and non-blocking claims
 * provable from the trace alone.
 */

export type TraceLevel = "header" | "event" | "probe" | "result";

export interface TraceRecord {
  ts: number;
  level: TraceLevel;
  probe: string;
  kind: string;
  data: unknown;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Truncated hash for trace records, so traces stay small and non-sensitive. */
export function shortHash(text: string): string {
  return sha256(text).slice(0, 20);
}

const CREDENTIAL_KEYS =
  /^(apiKey|key|authorization|token|secret|password|auth|credentials)$/i;

/** Keys whose values are content-bearing and therefore always hashed. */
const CONTENT_KEYS =
  /reasoning|thinking|content|text|payload|command|args|result|message|prompt|system|body|data/i;

const HASH_LONG_STRING_OVER = 64;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "<max-depth>";
  if (typeof value === "string") {
    return value.length > HASH_LONG_STRING_OVER
      ? `sha256:${shortHash(value)}`
      : value;
  }
  if (
    typeof value === "bigint" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((v) => redact(v, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (CREDENTIAL_KEYS.test(k)) {
        out[k] = "<redacted>";
      } else if (
        CONTENT_KEYS.test(k) &&
        (typeof v === "string" || typeof v === "number")
      ) {
        out[k] = `sha256:${shortHash(String(v))}`;
      } else {
        out[k] = redact(v, depth + 1);
      }
    }
    return out;
  }
  return `<${typeof value}>`;
}

/**
 * Structural summary of an arbitrary payload. The context probe uses this to
 * classify transcript vs reasoning visibility without retaining text. `hash`
 * covers the stable JSON of the whole value.
 */
export function summarizeShape(value: unknown): {
  keys: string[];
  roles: string[];
  blockTypes: string[];
  length: number;
  hash: string;
} {
  const keys = new Set<string>();
  const roles = new Set<string>();
  const blockTypes = new Set<string>();
  let length = 0;

  const walk = (v: unknown, d: number): void => {
    if (d > 8) return;
    if (typeof v === "string") {
      length += v.length;
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) walk(item, d + 1);
      return;
    }
    if (v && typeof v === "object") {
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        keys.add(k);
        if (k === "role" && typeof val === "string") roles.add(val);
        if (
          k === "type" &&
          typeof val === "string" &&
          /block|reasoning|thinking/i.test(val)
        ) {
          blockTypes.add(val);
        }
        if (typeof val === "object") walk(val, d + 1);
        else if (typeof val === "string") length += val.length;
      }
    }
  };
  walk(value, 0);

  let hash = "<unhashable>";
  try {
    hash = shortHash(JSON.stringify(value));
  } catch {
    hash = "<circular>";
  }

  return {
    keys: [...keys].sort(),
    roles: [...roles].sort(),
    blockTypes: [...blockTypes].sort(),
    length,
    hash,
  };
}

export class TraceWriter {
  readonly file: string;
  private headerWritten = false;

  constructor(dir: string, runId: string) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, `${runId}.jsonl`);
  }

  log(
    probe: string,
    kind: string,
    data: unknown,
    level: TraceLevel = "event",
  ): void {
    if (!this.headerWritten) {
      const header: TraceRecord = {
        ts: Date.now(),
        level: "header",
        probe: "spike",
        kind: "run_started",
        data: {
          piVersion: "0.84.2",
          runId: this.runId,
          startedAt: new Date().toISOString(),
        },
      };
      appendFileSync(this.file, JSON.stringify(header) + "\n");
      this.headerWritten = true;
    }
    const record: TraceRecord = {
      ts: Date.now(),
      level,
      probe,
      kind,
      data: redact(data),
    };
    appendFileSync(this.file, JSON.stringify(record) + "\n");
  }

  get runId(): string {
    return this.file.split("/").pop()!.replace(/\.jsonl$/, "");
  }
}

export function resolveTraceDir(): string {
  return (
    process.env.PI_ADVISOR_SPIKE_DIR ?? join(process.cwd(), ".pi-advisor-spike")
  );
}

export function makeRunId(): string {
  const iso = new Date().toISOString().replace(/[:.]/g, "-");
  return `run-${iso}`;
}

/** Blocking sleep that resolves early (with `aborted: true`) on signal abort. */
export function abortableSleep(
  ms: number,
  signal?: AbortSignal,
): Promise<{ sleptMs: number; aborted: boolean }> {
  const start = Date.now();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ sleptMs: Date.now() - start, aborted: true });
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve({ sleptMs: Date.now() - start, aborted: true });
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve({ sleptMs: Date.now() - start, aborted: false });
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
