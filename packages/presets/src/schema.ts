import { z } from "zod";

const KEBAB_CASE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const ProvenanceBasisSchema = z.enum(["data", "assumption"]);
export type ProvenanceBasis = z.infer<typeof ProvenanceBasisSchema>;

export const FieldProvenanceSchema = z
  .strictObject({
    basis: ProvenanceBasisSchema,
    source: z.string(),
    notes: z.string(),
  })
  .refine((f) => f.basis !== "data" || f.source.trim().length > 0, {
    message: 'Field provenance source must be non-empty when basis is "data"',
    path: ["source"],
  });
export type FieldProvenance = z.infer<typeof FieldProvenanceSchema>;

export const PresetNetworkSchema = z.strictObject({
  downloadKbps: z.number().finite().min(50),
  uploadKbps: z.number().finite().min(50),
  rttMs: z.number().finite().min(0).max(2000),
  jitterMs: z.number().finite().min(0).max(1000),
  packetLossPct: z.number().finite().min(0).max(30),
});

export const PresetDeviceSchema = z.strictObject({
  cpuSlowdown: z.number().finite().min(1).max(20),
  memoryMb: z.number().int().min(512).max(8192),
  cpus: z.number().int().min(1).max(16),
});

export const PresetProvenanceV2Schema = z.strictObject({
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
export type PresetProvenanceV2 = z.infer<typeof PresetProvenanceV2Schema>;

export const PresetV2Schema = z.strictObject({
  schemaVersion: z.literal(2),
  name: z.string().regex(KEBAB_CASE_RE, "Preset name must be kebab-case"),
  description: z.string().min(1),
  network: PresetNetworkSchema,
  device: PresetDeviceSchema,
  provenance: PresetProvenanceV2Schema,
});
export type PresetV2 = z.infer<typeof PresetV2Schema>;

export const PresetV1Schema = z.strictObject({
  schemaVersion: z.literal(1),
  name: z.string().regex(KEBAB_CASE_RE, "Preset name must be kebab-case"),
  description: z.string().min(1),
  network: PresetNetworkSchema,
  device: PresetDeviceSchema,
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
export type PresetV1 = z.infer<typeof PresetV1Schema>;

/** Accepts either schemaVersion 2 (current) or schemaVersion 1 (legacy adapter input). */
export const PresetSchema = z.discriminatedUnion("schemaVersion", [
  PresetV2Schema,
  PresetV1Schema,
]);
export type AnyPreset = z.infer<typeof PresetSchema>;

/** Normalized runtime preset representation (always v2). */
export type Preset = PresetV2;

/**
 * Derived verification status: true ONLY when every network field has basis === "data".
 * Device fields are assumptions (CPU slowdown is a multiplier on runner CPU).
 */
export function isPresetVerified(preset: PresetV2): boolean {
  const net = preset.provenance.network;
  return (
    net.downloadKbps.basis === "data" &&
    net.uploadKbps.basis === "data" &&
    net.rttMs.basis === "data" &&
    net.jitterMs.basis === "data" &&
    net.packetLossPct.basis === "data"
  );
}

/**
 * Returns the first non-empty field provenance source (preferring network fields).
 */
export function summarizePresetSource(preset: PresetV2): string {
  const candidates = [
    preset.provenance.network.downloadKbps.source,
    preset.provenance.network.uploadKbps.source,
    preset.provenance.network.rttMs.source,
    preset.provenance.network.jitterMs.source,
    preset.provenance.network.packetLossPct.source,
    preset.provenance.device.cpuSlowdown.source,
    preset.provenance.device.memoryMb.source,
    preset.provenance.device.cpus.source,
  ];
  for (const s of candidates) {
    if (s.trim().length > 0) return s.trim();
  }
  return "";
}

/**
 * Converts a legacy v1 preset into the v2 per-field provenance structure,
 * conservatively marking every field as basis "assumption" and emitting a warning.
 */
export function adaptPresetV1ToV2(v1: PresetV1): {
  preset: PresetV2;
  warnings: string[];
} {
  const noteSuffix = v1.provenance.notes
    ? `Adapted from v1 preset: ${v1.provenance.notes}`
    : "Adapted from v1 preset (no per-field provenance supplied).";
  const field = (): FieldProvenance => ({
    basis: "assumption",
    source: v1.provenance.source,
    notes: noteSuffix,
  });

  const preset: PresetV2 = {
    schemaVersion: 2,
    name: v1.name,
    description: v1.description,
    network: { ...v1.network },
    device: { ...v1.device },
    provenance: {
      network: {
        downloadKbps: field(),
        uploadKbps: field(),
        rttMs: field(),
        jitterMs: field(),
        packetLossPct: field(),
      },
      device: {
        cpuSlowdown: field(),
        memoryMb: field(),
        cpus: field(),
      },
    },
  };

  return {
    preset,
    warnings: [
      `Preset "${v1.name}" uses legacy schemaVersion 1; all fields were adapted as basis "assumption". Upgrade it to schemaVersion 2 with per-field provenance.`,
    ],
  };
}

export interface ParsedPresetResult {
  preset: PresetV2;
  verified: boolean;
  sourceSchemaVersion: 1 | 2;
  warnings: string[];
}

export function parsePreset(raw: unknown): ParsedPresetResult {
  const parsed = PresetSchema.parse(raw);
  if (parsed.schemaVersion === 2) {
    return {
      preset: parsed,
      verified: isPresetVerified(parsed),
      sourceSchemaVersion: 2,
      warnings: [],
    };
  }
  const adapted = adaptPresetV1ToV2(parsed);
  return {
    preset: adapted.preset,
    verified: isPresetVerified(adapted.preset),
    sourceSchemaVersion: 1,
    warnings: adapted.warnings,
  };
}
