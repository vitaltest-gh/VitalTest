import { z } from "zod";

export const AggregatedMetricSchema = z.strictObject({
  median: z.number().nullable(),
  min: z.number().nullable(),
  max: z.number().nullable(),
  mean: z.number().nullable(),
  stdev: z.number().nullable(),
  cv: z.number().nullable(),
  values: z.array(z.number().nullable()),
  nullCount: z.number().int().min(0),
  unstable: z.boolean(),
  warnings: z.array(z.string()),
});

export const CpuThrottleInfoSchema = z.strictObject({
  requestedRate: z.number().finite().min(1),
  baselineMs: z.number().min(0).nullable(),
  preMs: z.number().min(0).nullable(),
  postMs: z.number().min(0).nullable(),
  preEffectiveSlowdown: z.number().min(0).nullable(),
  postEffectiveSlowdown: z.number().min(0).nullable(),
  cpuThrottleVerified: z.boolean(),
  invalidReason: z.string().nullable(),
});

export const UnmeasuredHarEntrySchema = z.strictObject({
  url: z.string(),
  status: z.number().int().nullable(),
  resourceType: z.string().nullable(),
});

export const TransferReconciliationSchema = z.strictObject({
  cdpKb: z.number().min(0),
  harKb: z.number().min(0).nullable(),
  diffPct: z.number().min(0).nullable(),
  status: z.enum(["OK", "OK_WITH_UNMEASURED", "MISMATCH"]),
  skipped: z.record(z.string(), z.number().int().min(0)),
  unmeasuredCount: z.number().int().min(0),
  unmeasured: z.array(UnmeasuredHarEntrySchema),
});

export const LcpElementInfoSchema = z.strictObject({
  tag: z.string().nullable(),
  id: z.string().nullable(),
  url: z.string().nullable(),
  size: z.number().nullable(),
});

export const LcpSubPartsSchema = z.strictObject({
  ttfbMs: z.number().min(0).nullable(),
  resourceLoadDelayMs: z.number().min(0).nullable(),
  requestQueueMs: z.number().min(0).nullable().optional(),
  resourceLoadDurationMs: z.number().min(0).nullable(),
  elementRenderDelayMs: z.number().min(0).nullable(),
});

export const LcpResourceTimingSchema = z.strictObject({
  startTime: z.number().min(0),
  requestStart: z.number().min(0),
  responseEnd: z.number().min(0),
});

export const LcpDiagnosticsSchema = z.strictObject({
  element: LcpElementInfoSchema.nullable(),
  subParts: LcpSubPartsSchema.nullable(),
  resourceTiming: LcpResourceTimingSchema.nullable().optional(),
});

export const PassResultSchema = z.strictObject({
  pass: z.number().int().min(1),
  attempt: z.number().int().min(1),
  valid: z.boolean(),
  invalidReason: z.string().nullable(),
  lcpMs: z.number().nullable(),
  fcpMs: z.number().nullable(),
  tbtMs: z.number().nullable(),
  longTaskCount: z.number().int().min(0),
  longTaskTotalMs: z.number().min(0).nullable(),
  lcpDiagnostics: LcpDiagnosticsSchema.nullable().optional(),
  clickToPaintMs: z.record(z.string(), z.number().nullable()),
  jsHeapPeakMb: z.number().nullable(),
  heapSamples: z.number().int().min(0),
  totalTransferredKb: z.number().min(0).nullable(),
  harTransferredKb: z.number().min(0).nullable(),
  transferVerified: z.boolean().optional(),
  transferReconciliation: TransferReconciliationSchema.nullable().optional(),
  settleReason: z.enum(["idle", "timeout"]).nullable().optional(),
  settleMs: z.number().min(0).nullable().optional(),
  ignoredInFlight: z.record(z.string(), z.number().int().min(0)).optional(),
  inFlightRequests: z.array(z.string()).optional(),
  documentStatus: z.number().int().min(100).max(599).nullable().optional(),
  documentOrigin: z.string().nullable().optional(),
  documentTitle: z.string().nullable().optional(),
  documentBytes: z.number().int().min(0).nullable().optional(),
  requestedUrl: z.string().nullable().optional(),
  finalUrl: z.string().nullable().optional(),
  ignoredUnmatchedCount: z.number().int().min(0).optional(),
  ignoredUnmatchedBytes: z.number().int().min(0).optional(),
  blockedCount: z.number().int().min(0).optional(),
  requestCount: z.number().int().min(0).optional(),
  harPath: z.string(),
  cpuThrottle: CpuThrottleInfoSchema,
  oomSuspected: z.boolean(),
  error: z.string().nullable(),
  warnings: z.array(z.string()),
});

export const ShapingMethodSchema = z.enum([
  "netem",
  "toxiproxy",
  "cdp-emulation",
  "none",
]);

export const AppliedLimitsSchema = z.strictObject({
  memoryMb: z.number().int().positive().nullable(),
  cpus: z.number().positive().nullable(),
  source: z.enum(["cgroup-v2", "cgroup-v1", "none"]),
});

export const ShapingProbeSchema = z.strictObject({
  probeTarget: z.string(),
  probeSource: z.enum(["sidecar", "target-fallback"]).optional(),
  downloadProbeUrl: z.string().nullable(),
  baselineRttMs: z.number().min(0).nullable(),
  shapedRttMs: z.number().min(0).nullable(),
  expectedRttMs: z.number().min(0),
  rttDeltaPct: z.number().nullable(),
  achievedDownloadKbps: z.number().min(0).nullable(),
  expectedDownloadKbps: z.number().min(0),
  downloadProbeBytes: z.number().int().min(0).nullable(),
  warnings: z.array(z.string()),
});

const FieldProvenanceSchema = z.strictObject({
  basis: z.enum(["data", "assumption"]),
  source: z.string(),
  notes: z.string(),
});

const PresetProvenanceV2Schema = z.strictObject({
  network: z.strictObject({
    downloadKbps: FieldProvenanceSchema,
    uploadKbps: FieldProvenanceSchema,
    rttMs: FieldProvenanceSchema,
    jitterMs: FieldProvenanceSchema,
    packetLossPct: FieldProvenanceSchema,
  }),
  device: z.strictObject({
    cpuSlowdown: FieldProvenanceSchema,
    memoryMb: FieldProvenanceSchema,
    cpus: FieldProvenanceSchema,
  }),
});

export const EnvironmentSchema = z.strictObject({
  preset: z.strictObject({
    name: z.string(),
    schemaVersion: z.number().int().min(1),
    sourceSchemaVersion: z.union([z.literal(1), z.literal(2)]).optional(),
    verified: z.boolean(),
    source: z.string(),
    origin: z.enum(["builtin", "custom"]),
    path: z.string().nullable(),
    network: z
      .strictObject({
        downloadKbps: z.number(),
        uploadKbps: z.number(),
        rttMs: z.number(),
        jitterMs: z.number(),
        packetLossPct: z.number(),
      })
      .optional(),
    device: z
      .strictObject({
        cpuSlowdown: z.number(),
        memoryMb: z.number(),
        cpus: z.number(),
      })
      .optional(),
    fieldProvenance: PresetProvenanceV2Schema.optional(),
  }),
  shapingMethod: ShapingMethodSchema,
  shapingFallbackReason: z.string().nullable(),
  appliedLimits: AppliedLimitsSchema,
  notApplied: z.array(z.string()),
  shapingProbe: ShapingProbeSchema.nullable(),
  versions: z.strictObject({
    node: z.string(),
    playwright: z.string(),
    chromium: z.string(),
  }),
  host: z.strictObject({
    platform: z.string(),
    arch: z.string(),
    osRelease: z.string(),
    cpuModel: z.string(),
    cpuCores: z.number().int().min(1),
    totalMemoryMb: z.number().int().min(1),
  }),
  cpuBenchmark: z.strictObject({
    workload: z.string(),
    runsMs: z.array(z.number().min(0)).min(1),
    medianMs: z.number().min(0),
  }),
  heapSampleIntervalMs: z.number().int().min(1),
});

export const ResultsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  timestamp: z.string(),
  flow: z.strictObject({
    name: z.string(),
    stepCount: z.number().int().min(1),
  }),
  passCount: z.number().int().min(1),
  validPassCount: z.number().int().min(0),
  cpuThrottleRetryCount: z.number().int().min(0),
  insufficientValidPasses: z.boolean(),
  warmupPasses: z.number().int().min(0),
  unstableCvThreshold: z.number().positive(),
  unstableMinSpread: z.strictObject({
    ms: z.number().nonnegative(),
    kb: z.number().nonnegative(),
    mb: z.number().nonnegative(),
  }),
  metricDefinitions: z.strictObject({
    lcpMs: z.string(),
    tbtMs: z.string(),
    clickToPaintMs: z.string(),
    jsHeapPeakMb: z.string(),
    totalTransferredKb: z.string(),
  }),
  metrics: z.strictObject({
    lcpMs: AggregatedMetricSchema,
    fcpMs: AggregatedMetricSchema,
    tbtMs: AggregatedMetricSchema,
    jsHeapPeakMb: AggregatedMetricSchema,
    totalTransferredKb: AggregatedMetricSchema,
    clickToPaintMs: z.record(z.string(), AggregatedMetricSchema),
  }),
  passes: z.array(PassResultSchema).min(1),
  environment: EnvironmentSchema,
  warnings: z.array(z.string()),
});

export type Results = z.infer<typeof ResultsSchema>;
export type PassResult = z.infer<typeof PassResultSchema>;
