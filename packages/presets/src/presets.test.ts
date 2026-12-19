import { describe, expect, it } from "vitest";
import { listPresets, loadPreset, PresetSchema } from "./index.js";

function validPreset() {
  return {
    schemaVersion: 1 as const,
    name: "sample-preset",
    description: "Sample valid preset for testing",
    network: {
      downloadKbps: 2000,
      uploadKbps: 1000,
      rttMs: 100,
      jitterMs: 20,
      packetLossPct: 1,
    },
    device: {
      cpuSlowdown: 4,
      memoryMb: 2048,
      cpus: 2,
    },
    provenance: {
      source: "",
      notes: "placeholder, replace with TRAI/CrUX-derived values",
      verified: false,
    },
  };
}

describe("@vitaltest/presets", () => {
  it("listPresets() returns sorted preset names", () => {
    const names = listPresets();
    expect(names.length).toBeGreaterThan(0);
    expect(names).toEqual([...names].sort());
    expect(names).toEqual([
      "budget-android-floor",
      "tier2-jio-peak",
      "tier3-patchy-4g",
    ]);
  });

  it("every shipped preset passes PresetSchema, matches its filename, and is unverified", () => {
    for (const name of listPresets()) {
      const preset = loadPreset(name);
      expect(() => PresetSchema.parse(preset)).not.toThrow();
      expect(preset.name).toBe(name);
      expect(preset.provenance.verified).toBe(false);
    }
  });

  it("loadPreset() throws an error listing valid names for unknown preset", () => {
    const validNames = listPresets();
    let message = "";
    try {
      loadPreset("nonexistent");
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("nonexistent");
    for (const validName of validNames) {
      expect(message).toContain(validName);
    }
  });

  it("rejects negative kbps", () => {
    const invalid = validPreset();
    invalid.network.downloadKbps = -100;
    expect(PresetSchema.safeParse(invalid).success).toBe(false);
  });

  it("rejects extra unknown keys at top level and nested objects", () => {
    const topExtra = { ...validPreset(), unexpected: true };
    expect(PresetSchema.safeParse(topExtra).success).toBe(false);

    const base = validPreset();
    const nestedExtra = {
      ...base,
      network: { ...base.network, extra: 123 },
    };
    expect(PresetSchema.safeParse(nestedExtra).success).toBe(false);
  });

  it("rejects wrong schemaVersion", () => {
    const wrongVersion = { ...validPreset(), schemaVersion: 2 };
    expect(PresetSchema.safeParse(wrongVersion).success).toBe(false);
  });

  it("rejects provenance.verified=true when provenance.source is empty or whitespace", () => {
    const emptySource = validPreset();
    emptySource.provenance.verified = true;
    emptySource.provenance.source = "";
    expect(PresetSchema.safeParse(emptySource).success).toBe(false);

    const whitespaceSource = validPreset();
    whitespaceSource.provenance.verified = true;
    whitespaceSource.provenance.source = "   ";
    expect(PresetSchema.safeParse(whitespaceSource).success).toBe(false);

    const withSource = validPreset();
    withSource.provenance.verified = true;
    withSource.provenance.source = "TRAI MySpeed 2026-Q1";
    expect(PresetSchema.safeParse(withSource).success).toBe(true);
  });
});
