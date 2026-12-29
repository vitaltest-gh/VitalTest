import { z } from "zod";
import { EnvironmentSchema, PassResultSchema } from "./results.schema.js";

export const LossRegimeSchema = z.enum(["loss-free", "low", "resilience"]);
export type LossRegime = z.infer<typeof LossRegimeSchema>;

export const RegimePolicySchema = z.enum([
  "verdict",
  "confirmRequired",
  "noVerdict",
  "informational",
]);
export type RegimePolicy = z.infer<typeof RegimePolicySchema>;

export const MetricRuleSchema = z.strictObject({
  tier: z.enum(["verdict", "cpu-gated", "informational"]),
  unit: z.enum(["ms", "KB", "MB", "count"]),
  relThreshold: z.number().nonnegative(),
  absFloor: z.number().nonnegative(),
  regimes: z.strictObject({
    "loss-free": RegimePolicySchema,
    low: RegimePolicySchema,
    resilience: RegimePolicySchema,
  }),
});

export const MetricVerdictSchema = z.enum([
  "REGRESSION",
  "IMPROVEMENT",
  "UNCHANGED",
  "UNCONFIRMED (noise)",
  "UNCONFIRMED (within noise)",
  "INFORMATIONAL",
  "NO_VERDICT",
  "INCONCLUSIVE",
]);
export type MetricVerdict = z.infer<typeof MetricVerdictSchema>;

export const OverallVerdictSchema = z.enum([
  "REGRESSION",
  "IMPROVEMENT",
  "UNCHANGED",
  "UNCONFIRMED (noise)",
  "UNCONFIRMED (within noise)",
  "RESILIENCE_ONLY",
  "INCONCLUSIVE",
  "UNMEASURABLE",
]);
export type OverallVerdict = z.infer<typeof OverallVerdictSchema>;

export const SideSpreadSchema = z.strictObject({
  min: z.number().nullable(),
  median: z.number().nullable(),
  max: z.number().nullable(),
  values: z.array(z.number().nullable()),
});

export const CompareMetricResultSchema = z.strictObject({
  metric: z.string(),
  unit: z.enum(["ms", "KB", "MB", "count"]),
  tier: z.enum(["verdict", "cpu-gated", "informational"]),
  regimePolicy: RegimePolicySchema,
  confirmRequired: z.boolean(),
  floor: z.number().nonnegative(),
  relativeThreshold: z.number().nonnegative(),
  baseMedian: z.number().nullable(),
  headMedian: z.number().nullable(),
  deltaAbs: z.number().nullable(),
  deltaPct: z.number().nullable(),
  nBase: z.number().int().min(0),
  nHead: z.number().int().min(0),
  pValue: z.number().min(0).max(1).nullable(),
  practicalFlag: z.boolean(),
  separationFlag: z.boolean().nullable(),
  baseSpread: SideSpreadSchema,
  headSpread: SideSpreadSchema,
  firstRoundVerdict: MetricVerdictSchema,
  finalVerdict: MetricVerdictSchema,
  reason: z.string().nullable(),
});
export type CompareMetricResult = z.infer<typeof CompareMetricResultSchema>;

export const CompareSideSummarySchema = z.strictObject({
  flowName: z.string(),
  stepCount: z.number().int().min(1),
  requiredPairs: z.number().int().min(1),
  validPassCount: z.number().int().min(0),
  totalAttempts: z.number().int().min(0),
  cpuThrottleRetryCount: z.number().int().min(0),
  insufficientValidPasses: z.boolean(),
  allCpuThrottleVerified: z.boolean(),
});

export const ComparePassRecordSchema = PassResultSchema.extend({
  side: z.enum(["base", "head"]),
  round: z.enum(["initial", "confirm"]),
  slot: z.number().int().min(1),
});
export type ComparePassRecord = z.infer<typeof ComparePassRecordSchema>;

export const CompareContextSchema = z.strictObject({
  baseUrl: z.string().optional(),
  headUrl: z.string().optional(),
  baseLabel: z.string().optional(),
  headLabel: z.string().optional(),
  baseRef: z.string().optional(),
  headRef: z.string().optional(),
  flowName: z.string().optional(),
  runUrl: z.string().optional(),
  repoUrl: z.string().optional(),
});
export type CompareContext = z.infer<typeof CompareContextSchema>;

export const ComparePhaseTimingsSchema = z.strictObject({
  shapingMs: z.number().min(0).optional(),
  probeMs: z.number().min(0).optional(),
  warmupMs: z.number().min(0).optional(),
  passesMs: z.number().min(0).optional(),
  confirmMs: z.number().min(0).optional(),
  finalizeMs: z.number().min(0).optional(),
});

export const ResourceDiffRowSchema = z.strictObject({
  key: z.string(),
  method: z.string(),
  url: z.string(),
  resourceType: z.string(),
  label: z.enum(["new", "removed", "larger", "smaller"]),
  baseMedianBytes: z.number().nonnegative(),
  headMedianBytes: z.number().nonnegative(),
  deltaBytes: z.number(),
  baseMedianKb: z.number().nonnegative(),
  headMedianKb: z.number().nonnegative(),
  deltaKb: z.number(),
});

export const ResourceDiffSchema = z.strictObject({
  keyRule: z.string(),
  thresholdKb: z.number().nonnegative(),
  maxRows: z.number().int().positive(),
  baseValidPasses: z.number().int().min(0),
  headValidPasses: z.number().int().min(0),
  rows: z.array(ResourceDiffRowSchema),
});

export const SideTargetHealthSchema = z.strictObject({
  requestedUrl: z.string(),
  requestedOrigin: z.string(),
  finalUrl: z.string(),
  finalOrigin: z.string(),
  status: z.number().int().nullable(),
  title: z.string(),
  documentBytes: z.number().int().min(0).nullable(),
});

export const TargetHealthSchema = z.strictObject({
  unmeasurable: z.boolean(),
  reasons: z.array(z.string()),
  warnings: z.array(z.string()),
  base: SideTargetHealthSchema.nullable(),
  head: SideTargetHealthSchema.nullable(),
});

export const BlockedRequestsSummarySchema = z.strictObject({
  patterns: z.array(z.string()),
  defaultsEnabled: z.boolean(),
  baseCount: z.number().int().min(0),
  headCount: z.number().int().min(0),
  totalCount: z.number().int().min(0),
  matchedPatterns: z.array(z.string()),
});

export const CompareResultSchema = z.strictObject({
  schemaVersion: z.literal(1),
  timestamp: z.string(),
  context: CompareContextSchema.optional(),
  lossRegime: LossRegimeSchema,
  confirmOnFlagTriggered: z.boolean(),
  confirmExtraPairsRun: z.number().int().min(0),
  overallVerdict: OverallVerdictSchema,
  inconclusiveReason: z.string().nullable(),
  targetHealth: TargetHealthSchema.optional(),
  blockedRequests: BlockedRequestsSummarySchema.optional(),
  ruleParameters: z.strictObject({
    metrics: z.record(z.string(), MetricRuleSchema),
    clickDefault: MetricRuleSchema,
    confirmExtraPairs: z.number().int().nonnegative(),
    maxConfirmExtraPairs: z.number().int().nonnegative(),
    separationAlpha: z.number().gt(0).lt(1),
    lowLossMaxPct: z.number().nonnegative(),
    maxCpuThrottleRetriesPerSide: z.number().int().nonnegative(),
  }),
  base: CompareSideSummarySchema,
  head: CompareSideSummarySchema,
  environment: EnvironmentSchema,
  metrics: z.array(CompareMetricResultSchema),
  lcpDiagnostics: z
    .strictObject({
      base: z.strictObject({
        ttfbMs: z.number().nullable(),
        resourceLoadDelayMs: z.number().nullable(),
        requestQueueMs: z.number().nullable().optional(),
        resourceLoadDurationMs: z.number().nullable(),
        elementRenderDelayMs: z.number().nullable(),
        distinctElements: z.number().int().min(0),
        changedPasses: z.number().int().min(0),
        identities: z.array(z.string()),
      }),
      head: z.strictObject({
        ttfbMs: z.number().nullable(),
        resourceLoadDelayMs: z.number().nullable(),
        requestQueueMs: z.number().nullable().optional(),
        resourceLoadDurationMs: z.number().nullable(),
        elementRenderDelayMs: z.number().nullable(),
        distinctElements: z.number().int().min(0),
        changedPasses: z.number().int().min(0),
        identities: z.array(z.string()),
      }),
    })
    .optional(),
  resourceDiff: ResourceDiffSchema.optional(),
  phaseTimings: ComparePhaseTimingsSchema.optional(),
  passes: z.array(ComparePassRecordSchema),
  warnings: z.array(z.string()),
});
export type CompareResult = z.infer<typeof CompareResultSchema>;
