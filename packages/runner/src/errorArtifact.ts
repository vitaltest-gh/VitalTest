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
  }
): void {
  try {
    mkdirSync(outDir, { recursive: true });
    const message = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? error.stack ?? null : null;
    const payload: ErrorArtifactPayload = {
      message,
      stack,
      phase: meta.phase,
      side: meta.side,
      attempt: meta.attempt,
      partialPasses: meta.partialPasses,
    };
    writeFileSync(
      join(outDir, fileName),
      `${JSON.stringify(payload, null, 2)}\n`,
      "utf8"
    );
  } catch {
    // Never mask the original exception if writing the error artifact fails.
  }
}
