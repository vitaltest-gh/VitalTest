import { z } from "zod";

const KEBAB_CASE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const PresetSchema = z.strictObject({
  schemaVersion: z.literal(1),
  name: z.string().regex(KEBAB_CASE_RE, "Preset name must be kebab-case"),
  description: z.string().min(1),
  network: z.strictObject({
    downloadKbps: z.number().finite().min(50),
    uploadKbps: z.number().finite().min(50),
    rttMs: z.number().finite().min(0).max(2000),
    jitterMs: z.number().finite().min(0).max(1000),
    packetLossPct: z.number().finite().min(0).max(30),
  }),
  device: z.strictObject({
    cpuSlowdown: z.number().finite().min(1).max(20),
    memoryMb: z.number().int().min(512).max(8192),
    cpus: z.number().int().min(1).max(16),
  }),
  provenance: z
    .strictObject({
      source: z.string(),
      notes: z.string(),
      verified: z.boolean(),
    })
    .refine((p) => !p.verified || p.source.trim().length > 0, {
      message: "provenance.source must be non-empty when provenance.verified is true",
      path: ["source"],
    }),
});

export type Preset = z.infer<typeof PresetSchema>;
