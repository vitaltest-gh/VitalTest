import { readFileSync } from "node:fs";
import { z } from "zod";

const HttpUrlSchema = z.url({ protocol: /^https?$/ });

export const GotoStepSchema = z.strictObject({
  type: z.literal("goto"),
  url: HttpUrlSchema,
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
    throw new Error(`Invalid --url "${url}": must be an http(s) URL`);
  }

  return FlowSchema.parse({
    name: `url:${parsed.data}`,
    steps: [{ type: "goto", url: parsed.data }],
  });
}
