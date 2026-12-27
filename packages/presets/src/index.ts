import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parsePreset,
  type ParsedPresetResult,
  type Preset,
} from "./schema.js";

export {
  adaptPresetV1ToV2,
  FieldProvenanceSchema,
  isPresetVerified,
  parsePreset,
  PresetDeviceSchema,
  PresetNetworkSchema,
  PresetProvenanceV2Schema,
  PresetSchema,
  PresetV1Schema,
  PresetV2Schema,
  ProvenanceBasisSchema,
  summarizePresetSource,
  type AnyPreset,
  type FieldProvenance,
  type ParsedPresetResult,
  type Preset,
  type PresetProvenanceV2,
  type PresetV1,
  type PresetV2,
  type ProvenanceBasis,
} from "./schema.js";

export const DEFAULT_PRESET = "india-4g-p20";

const PRESETS_DIR = fileURLToPath(new URL("./presets", import.meta.url));

export function listPresets(): string[] {
  return readdirSync(PRESETS_DIR)
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length))
    .sort();
}

export function loadPresetWithMeta(name: string): ParsedPresetResult {
  const validNames = listPresets();
  if (!validNames.includes(name)) {
    throw new Error(
      `Unknown preset "${name}". Valid presets: ${validNames.join(", ")}`
    );
  }

  const filePath = join(PRESETS_DIR, `${name}.json`);
  const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
  return parsePreset(raw);
}

export function loadPreset(name: string): Preset {
  return loadPresetWithMeta(name).preset;
}
