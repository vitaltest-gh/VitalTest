import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PRESET,
  isPresetVerified,
  listPresets,
  loadPreset,
  loadPresetWithMeta,
  parsePreset,
  PresetSchema,
  PresetV1Schema,
  PresetV2Schema,
} from "./index.js";

function validField(
  basis: "data" | "assumption" = "assumption",
  source = "",
  notes = "test note"
) {
  return { basis, source, notes };
}

function validV2Preset() {
  return {
    schemaVersion: 2 as const,
    name: "sample-preset",
    description: "Sample valid v2 preset for testing",
    network: {
      downloadKbps: 4000,
      uploadKbps: 800,
      rttMs: 150,
      jitterMs: 0,
      packetLossPct: 0,
    },
    device: {
      cpuSlowdown: 4,
      memoryMb: 2048,
      cpus: 2,
    },
    provenance: {
      network: {
        downloadKbps: validField("data", "TRAI MySpeed test"),
        uploadKbps: validField("data", "TRAI MySpeed test"),
        rttMs: validField("assumption"),
        jitterMs: validField("assumption"),
        packetLossPct: validField("assumption"),
      },
      device: {
        cpuSlowdown: validField("assumption"),
        memoryMb: validField("assumption"),
        cpus: validField("assumption"),
      },
    },
  };
}

function validV1Preset() {
  return {
    schemaVersion: 1 as const,
    name: "legacy-preset",
    description: "Legacy v1 preset",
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
      source: "Legacy source",
      notes: "legacy notes",
      verified: true,
    },
  };
}

describe("@vitaltest/presets", () => {
  it("listPresets() returns the shipped v2 preset names sorted and DEFAULT_PRESET exists", () => {
    const names = listPresets();
    expect(names).toEqual([
      "india-4g-p10",
      "india-4g-p20",
      "india-4g-p20-lossy",
      "india-4g-p50",
    ]);
    expect(DEFAULT_PRESET).toBe("india-4g-p20");
    expect(names).toContain(DEFAULT_PRESET);
  });

  it("every shipped preset passes PresetV2Schema, matches its filename, and is derived-unverified", () => {
    for (const name of listPresets()) {
      const { preset, verified, sourceSchemaVersion, warnings } =
        loadPresetWithMeta(name);
      expect(() => PresetV2Schema.parse(preset)).not.toThrow();
      expect(preset.name).toBe(name);
      expect(sourceSchemaVersion).toBe(2);
      expect(warnings).toEqual([]);
      expect(verified).toBe(false);
      expect(isPresetVerified(preset)).toBe(false);
    }
  });

  it("shipped preset bandwidths match pipelines/trai/output/summary.json rounded values", () => {
    const summaryPath = resolve(
      import.meta.dirname,
      "../../../pipelines/trai/output/summary.json"
    );
    const summary = JSON.parse(readFileSync(summaryPath, "utf8")) as {
      cleaned_pooled: {
        download_kbps: { p10: number; p20: number; p50: number };
        upload_kbps: { p10: number; p20: number; p50: number };
      };
    };

    const cases = [
      {
        name: "india-4g-p10",
        dl: Math.round(summary.cleaned_pooled.download_kbps.p10),
        ul: Math.round(summary.cleaned_pooled.upload_kbps.p10),
        basis: "data" as const,
        loss: 0,
        jitter: 0,
      },
      {
        name: "india-4g-p20",
        dl: Math.round(summary.cleaned_pooled.download_kbps.p20),
        ul: Math.round(summary.cleaned_pooled.upload_kbps.p20),
        basis: "data" as const,
        loss: 0,
        jitter: 0,
      },
      {
        name: "india-4g-p50",
        dl: Math.round(summary.cleaned_pooled.download_kbps.p50),
        ul: Math.round(summary.cleaned_pooled.upload_kbps.p50),
        basis: "data" as const,
        loss: 0,
        jitter: 0,
      },
      {
        name: "india-4g-p20-lossy",
        dl: Math.round(summary.cleaned_pooled.download_kbps.p20),
        ul: Math.round(summary.cleaned_pooled.upload_kbps.p20),
        basis: "assumption" as const,
        loss: 3,
        jitter: 30,
      },
    ];

    for (const c of cases) {
      const preset = loadPreset(c.name);
      expect(preset.network.downloadKbps, `${c.name} downloadKbps`).toBe(c.dl);
      expect(preset.network.uploadKbps, `${c.name} uploadKbps`).toBe(c.ul);
      expect(preset.network.rttMs, `${c.name} rttMs`).toBe(150);
      expect(preset.network.jitterMs, `${c.name} jitterMs`).toBe(c.jitter);
      expect(preset.network.packetLossPct, `${c.name} packetLossPct`).toBe(c.loss);
      expect(preset.device).toEqual({ cpuSlowdown: 4, memoryMb: 2048, cpus: 2 });
      expect(preset.provenance.network.downloadKbps.basis).toBe(c.basis);
      expect(preset.provenance.network.uploadKbps.basis).toBe(c.basis);
      expect(preset.provenance.network.rttMs.basis).toBe("assumption");
      expect(preset.provenance.network.jitterMs.basis).toBe("assumption");
      expect(preset.provenance.network.packetLossPct.basis).toBe("assumption");
      expect(preset.provenance.device.cpuSlowdown.basis).toBe("assumption");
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

  it("derives verified=true only when every network field has basis 'data'", () => {
    const partial = validV2Preset();
    expect(isPresetVerified(partial)).toBe(false);

    const allNetData = validV2Preset();
    allNetData.provenance.network.rttMs = validField("data", "Measured RTT");
    allNetData.provenance.network.jitterMs = validField("data", "Measured jitter");
    allNetData.provenance.network.packetLossPct = validField("data", "Measured loss");
    expect(PresetV2Schema.safeParse(allNetData).success).toBe(true);
    expect(isPresetVerified(allNetData)).toBe(true);
  });

  it("adapts legacy v1 presets by marking all fields 'assumption' and emitting a warning", () => {
    const v1 = validV1Preset();
    expect(PresetV1Schema.safeParse(v1).success).toBe(true);
    const parsed = parsePreset(v1);
    expect(parsed.sourceSchemaVersion).toBe(1);
    expect(parsed.verified).toBe(false);
    expect(parsed.preset.schemaVersion).toBe(2);
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toContain("legacy schemaVersion 1");

    for (const field of Object.values(parsed.preset.provenance.network)) {
      expect(field.basis).toBe("assumption");
    }
    for (const field of Object.values(parsed.preset.provenance.device)) {
      expect(field.basis).toBe("assumption");
    }
  });

  it("rejects basis='data' when source is empty or whitespace", () => {
    const bad = validV2Preset();
    bad.provenance.network.downloadKbps = validField("data", "   ");
    expect(PresetV2Schema.safeParse(bad).success).toBe(false);
    expect(PresetSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects negative kbps, extra unknown keys, and unsupported schemaVersion", () => {
    const neg = validV2Preset();
    neg.network.downloadKbps = -100;
    expect(PresetSchema.safeParse(neg).success).toBe(false);

    const topExtra = { ...validV2Preset(), unexpected: true };
    expect(PresetSchema.safeParse(topExtra).success).toBe(false);

    const base = validV2Preset();
    const nestedExtra = {
      ...base,
      network: { ...base.network, extra: 123 },
    };
    expect(PresetSchema.safeParse(nestedExtra).success).toBe(false);

    const wrongVersion = { ...validV2Preset(), schemaVersion: 3 };
    expect(PresetSchema.safeParse(wrongVersion).success).toBe(false);
  });

  it("still enforces v1 rule: verified=true requires non-empty source", () => {
    const emptySource = validV1Preset();
    emptySource.provenance.verified = true;
    emptySource.provenance.source = "";
    expect(PresetV1Schema.safeParse(emptySource).success).toBe(false);
    expect(PresetSchema.safeParse(emptySource).success).toBe(false);
  });
});
