import { z } from "zod";

export const RunCliOptionsSchema = z
  .strictObject({
    flow: z.string().min(1).optional(),
    url: z.string().min(1).optional(),
    preset: z.string().min(1).optional(),
    presetFile: z.string().min(1).optional(),
    passes: z.coerce.number().int().min(1).max(100),
    warmup: z.coerce.number().int().min(0).max(20),
    out: z.string().min(1),
    shaping: z.enum(["auto", "netem", "cdp", "none"]),
    allowHostShaping: z.boolean().optional(),
  })
  .refine((opts) => Boolean(opts.flow) !== Boolean(opts.url), {
    message: "Provide exactly one of --flow <file.json> or --url <url>.",
  })
  .refine((opts) => Boolean(opts.preset) !== Boolean(opts.presetFile), {
    message: "Provide exactly one of --preset <name> or --preset-file <path>.",
  });

export const CompareCliOptionsSchema = z
  .strictObject({
    base: z.string().min(1),
    head: z.string().min(1),
    preset: z.string().min(1).optional(),
    presetFile: z.string().min(1).optional(),
    pairs: z.coerce.number().int().min(1).max(100),
    maxParallel: z.coerce.number().int().min(1).optional(),
    out: z.string().min(1),
    shaping: z.enum(["auto", "netem", "cdp", "none"]),
    allowHostShaping: z.boolean().optional(),
    baseRef: z.string().min(1).optional(),
    headRef: z.string().min(1).optional(),
    runUrl: z.string().min(1).optional(),
    blockPattern: z.array(z.string().min(1)).optional(),
    blockDefaults: z.boolean().optional(),
  })
  .refine((opts) => Boolean(opts.preset) !== Boolean(opts.presetFile), {
    message: "Provide exactly one of --preset <name> or --preset-file <path>.",
  })
  .refine((opts) => (opts.maxParallel ?? 1) <= 1, {
    message:
      "Politeness guard: --max-parallel > 1 is not allowed (only sequential 1 is permitted).",
  });
