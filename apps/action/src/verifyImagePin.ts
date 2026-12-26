import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";

export const IMAGE_BUILD_PATHS: readonly string[] = [
  "docker",
  "packages/runner",
  "packages/presets",
  "pnpm-lock.yaml",
];

export const ImageDigestPinSchema = z.strictObject({
  image: z.string().min(1),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  version: z.string().min(1),
  builtFromSha: z.string().regex(/^[0-9a-f]{7,40}$/i),
  createdAt: z.string().min(1),
});
export type ImageDigestPin = z.infer<typeof ImageDigestPinSchema>;

export interface VerifyImagePinDeps {
  exists?: (path: string) => boolean;
  readFile?: (path: string) => string;
  /** Runs `docker buildx imagetools inspect <image>@<digest>` and returns exit status + stdout. */
  inspectImage: (imageRef: string) => { status: number; stdout: string; stderr: string };
  /** Runs `git merge-base --is-ancestor <rev> HEAD` and returns true if ancestor. */
  isAncestorOfHead: (rev: string) => boolean;
  /** Runs `git diff --quiet <rev> HEAD -- <paths...>` and returns true if no diff. */
  isCleanSinceRevision: (rev: string, paths: readonly string[]) => boolean;
}

export interface VerifyImagePinResult {
  ok: boolean;
  skipped: boolean;
  status: "skip-missing" | "ok" | "invalid-json" | "inspect-failed" | "not-ancestor" | "stale";
  message: string;
}

export function extractRevisionFromInspect(stdout: string): string | null {
  try {
    const parsed = JSON.parse(stdout) as {
      image?: {
        config?: {
          Labels?: Record<string, string>;
        };
      };
      config?: {
        Labels?: Record<string, string>;
      };
      manifest?: {
        annotations?: Record<string, string>;
      };
    };
    return (
      parsed.image?.config?.Labels?.["org.opencontainers.image.revision"] ??
      parsed.config?.Labels?.["org.opencontainers.image.revision"] ??
      parsed.manifest?.annotations?.["org.opencontainers.image.revision"] ??
      null
    );
  } catch {
    const match = stdout.match(
      /org\.opencontainers\.image\.revision["']?\s*[:=]\s*["']?([0-9a-f]{7,40})/i
    );
    return match?.[1] ?? null;
  }
}

export function verifyImagePin(
  digestPath: string,
  deps: VerifyImagePinDeps
): VerifyImagePinResult {
  const exists = deps.exists ?? existsSync;
  const readFile = deps.readFile ?? ((p: string) => readFileSync(p, "utf8"));

  if (!exists(digestPath)) {
    return {
      ok: true,
      skipped: true,
      status: "skip-missing",
      message: `NOTICE: ${digestPath} does not exist yet (expected before the first image release); skipping image-pin check.`,
    };
  }

  let pin: ImageDigestPin;
  try {
    pin = ImageDigestPinSchema.parse(JSON.parse(readFile(digestPath)));
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      status: "invalid-json",
      message: `Invalid image-digest.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const imageRef = `${pin.image}@${pin.digest}`;
  const inspectRes = deps.inspectImage(imageRef);
  if (inspectRes.status !== 0) {
    return {
      ok: false,
      skipped: false,
      status: "inspect-failed",
      message: `docker buildx imagetools inspect failed for ${imageRef}: ${inspectRes.stderr || inspectRes.stdout}`,
    };
  }

  const revision = extractRevisionFromInspect(inspectRes.stdout) ?? pin.builtFromSha;
  if (!deps.isAncestorOfHead(revision)) {
    return {
      ok: false,
      skipped: false,
      status: "not-ancestor",
      message: `Pinned image revision ${revision} is not an ancestor of HEAD.`,
    };
  }

  if (!deps.isCleanSinceRevision(revision, IMAGE_BUILD_PATHS)) {
    return {
      ok: false,
      skipped: false,
      status: "stale",
      message: `image is stale: rebuild and re-pin (changes detected since ${revision} in ${IMAGE_BUILD_PATHS.join(", ")})`,
    };
  }

  return {
    ok: true,
    skipped: false,
    status: "ok",
    message: `Image pin verified: ${imageRef} (revision ${revision} is current with HEAD).`,
  };
}
