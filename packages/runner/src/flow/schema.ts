import { readFileSync } from "node:fs";
import { z } from "zod";

function validateNoUserinfo(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}

export const HttpUrlSchema = z
  .url({ protocol: /^https?$/ })
  .refine(validateNoUserinfo, {
    message: "URLs with embedded userinfo (user:pass@host) are not allowed.",
  });

/**
 * Goto step URL schema (Step 2.3b):
 * - Preferred: relative path starting with `/` (e.g. `/`, `/shop?a=1#top`), excluding `//host`.
 * - Legacy (v0.2.1): absolute `http://` or `https://` URL without userinfo.
 */
export const GotoUrlSchema = z
  .string()
  .min(1)
  .refine(
    (value) => {
      if (value.startsWith("/")) {
        return !value.startsWith("//");
      }
      return HttpUrlSchema.safeParse(value).success;
    },
    {
      message:
        'goto url must be a relative path starting with "/" (not "//") or an http(s) URL without userinfo.',
    }
  );

export const GotoStepSchema = z.strictObject({
  type: z.literal("goto"),
  url: GotoUrlSchema,
});

export const FillStepSchema = z.strictObject({
  type: z.literal("fill"),
  selector: z.string().min(1),
  value: z.string(),
});

export const ClickStepSchema = z.strictObject({
  type: z.literal("click"),
  selector: z.string().min(1),
  measure: z.string().min(1).optional(),
});

export const WaitForSelectorStepSchema = z.strictObject({
  type: z.literal("waitForSelector"),
  selector: z.string().min(1),
  timeoutMs: z.number().int().positive().max(60_000).optional(),
});

export const FlowStepSchema = z.discriminatedUnion("type", [
  GotoStepSchema,
  FillStepSchema,
  ClickStepSchema,
  WaitForSelectorStepSchema,
]);

export const FlowSchema = z.strictObject({
  name: z.string().min(1),
  steps: z.array(FlowStepSchema).min(1),
});

export type FlowStep = z.infer<typeof FlowStepSchema>;
export type Flow = z.infer<typeof FlowSchema>;

/**
 * Resolves a validated flow against a target URL/origin:
 * - Relative `goto` paths starting with `/` resolve against `targetUrl`'s origin (standard URL resolution).
 * - Absolute `goto` URLs are rejected if they contain userinfo (`user:pass@host`).
 * - Absolute `goto` URLs are rewritten (`protocol`, `hostname`, `port`) ONLY when their origin
 *   matches the flow's first absolute `goto` origin (deprecated v0.2.1 behavior, returns a warning).
 * - Any absolute `goto` step with a different origin fails validation with a clear message naming the step.
 */
export function resolveFlowForTarget(
  flow: Flow,
  targetUrl: string
): { flow: Flow; warnings: string[] } {
  const target = new URL(targetUrl);
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new Error(`Invalid target URL "${targetUrl}": must use http:// or https://.`);
  }
  if (target.username !== "" || target.password !== "") {
    throw new Error(
      `Invalid target URL "${targetUrl}": embedded userinfo (user:pass@host) is not allowed.`
    );
  }

  let firstAbsoluteOrigin: string | null = null;
  for (let i = 0; i < flow.steps.length; i += 1) {
    const step = flow.steps[i]!;
    if (step.type === "goto" && !step.url.startsWith("/")) {
      const parsed = new URL(step.url);
      if (parsed.username !== "" || parsed.password !== "") {
        throw new Error(
          `Invalid flow step ${i + 1} (goto): embedded userinfo (user:pass@host) is not allowed.`
        );
      }
      if (firstAbsoluteOrigin === null) {
        firstAbsoluteOrigin = parsed.origin;
      }
    }
  }

  const warnings: string[] = [];
  let emittedDeprecatedWarning = false;
  const resolvedSteps = flow.steps.map((step, i) => {
    if (step.type !== "goto") return step;
    if (step.url.startsWith("/")) {
      if (step.url.startsWith("//")) {
        throw new Error(
          `Invalid flow step ${i + 1} (goto): protocol-relative URL "${step.url}" is not allowed.`
        );
      }
      return {
        ...step,
        url: new URL(step.url, target.origin).toString(),
      };
    }

    const stepUrl = new URL(step.url);
    if (firstAbsoluteOrigin && stepUrl.origin !== firstAbsoluteOrigin) {
      throw new Error(
        `Invalid flow step ${i + 1} (goto "${step.url}"): origin "${stepUrl.origin}" does not match the flow's first goto origin "${firstAbsoluteOrigin}". Use a relative path starting with "/" instead.`
      );
    }

    if (!emittedDeprecatedWarning) {
      emittedDeprecatedWarning = true;
      warnings.push(
        `Flow "${flow.name}" uses an absolute goto URL (deprecated; prefer relative paths like "/path" so flows stay origin-independent).`
      );
    }

    stepUrl.protocol = target.protocol;
    stepUrl.hostname = target.hostname;
    stepUrl.port = target.port;
    return {
      ...step,
      url: stepUrl.toString(),
    };
  });

  return {
    flow: { ...flow, steps: resolvedSteps },
    warnings,
  };
}

export function loadFlow(filePath: string): Flow {
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read flow file "${filePath}": ${message}`);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in flow file "${filePath}": ${message}`);
  }

  const result = FlowSchema.safeParse(parsedJson);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid flow file "${filePath}": ${issues}`);
  }

  return result.data;
}

export function urlToFlow(url: string): Flow {
  const parsed = HttpUrlSchema.safeParse(url);
  if (!parsed.success) {
    throw new Error(`Invalid --url "${url}": must be an http(s) URL without userinfo`);
  }

  return FlowSchema.parse({
    name: `url:${parsed.data}`,
    steps: [{ type: "goto", url: parsed.data }],
  });
}
