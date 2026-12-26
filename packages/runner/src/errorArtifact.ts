import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page, Request } from "playwright";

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

export function trackInFlightRequests(page: Page): {
  listInFlight: (limit?: number) => string[];
  detach: () => void;
} {
  const inFlight = new Map<Request, string>();
  const onRequest = (req: Request) => {
    inFlight.set(req, req.url());
  };
  const onDone = (req: Request) => {
    inFlight.delete(req);
  };
  page.on("request", onRequest);
  page.on("requestfinished", onDone);
  page.on("requestfailed", onDone);

  return {
    listInFlight(limit: number = 20) {
      return [...inFlight.values()].slice(0, limit);
    },
    detach() {
      page.off("request", onRequest);
      page.off("requestfinished", onDone);
      page.off("requestfailed", onDone);
    },
  };
}
