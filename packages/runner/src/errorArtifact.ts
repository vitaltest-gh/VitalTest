import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ErrorArtifactPayload {
  message: string;
  stack: string | null;
  phase: string;
  side: "base" | "head" | null;
  attempt: number | null;
  partialPasses: unknown[];
}

export function writeErrorArtifact(
  outDir: string,
  fileName: "compare-error.json" | "run-error.json",
  error: unknown,
  meta: {
    phase: string;
    side: "base" | "head" | null;
    attempt: number | null;
    partialPasses: unknown[];
    redactText?: (text: string) => string;
  }
): void {
  try {
    mkdirSync(outDir, { recursive: true });
    const rawMessage = error instanceof Error ? error.message : String(error);
    const rawStack = error instanceof Error ? error.stack ?? null : null;
    const redact = meta.redactText ?? ((s: string) => s);
    const message = redact(rawMessage);
    const stack = rawStack === null ? null : redact(rawStack);
    const payload: ErrorArtifactPayload = {
      message,
      stack,
      phase: meta.phase,
      side: meta.side,
      attempt: meta.attempt,
      partialPasses: meta.partialPasses,
    };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    writeFileSync(join(outDir, fileName), redact(serialized), "utf8");
  } catch {
    // Never mask the original exception if writing the error artifact fails.
  }
}
