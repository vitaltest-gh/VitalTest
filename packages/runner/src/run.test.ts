import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { RunCliOptionsSchema } from "./cliOptions.js";
import { buildEnvironmentBlock } from "./env.js";
import { isOomSuspectedError, loadPresetFile, loadPresetFileWithMeta } from "./run.js";

describe("isOomSuspectedError", () => {
  it("flags crashed pages and OOM-like errors", () => {
    expect(isOomSuspectedError(new Error("anything"), true)).toBe(true);
    expect(isOomSuspectedError(new Error("Target crashed"), false)).toBe(true);
    expect(isOomSuspectedError(new Error("Process exited with SIGKILL"), false)).toBe(true);
    expect(isOomSuspectedError(new Error("exit code 137"), false)).toBe(true);
  });

  it("does not flag ordinary selector or reconciliation errors", () => {
    expect(isOomSuspectedError(new Error("Timeout waiting for #btn"), false)).toBe(false);
    expect(isOomSuspectedError(new Error("Transfer size mismatch"), false)).toBe(false);
  });
});

describe("loadPresetFile and --preset-file validation", () => {
  const tempDirs: string[] = [];

  afterAll(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads and validates both calibration preset files", () => {
    const ratePath = resolve(
      import.meta.dirname,
      "../../../fixtures/presets/calibration-rate-only.json"
    );
    const latPath = resolve(
      import.meta.dirname,
      "../../../fixtures/presets/calibration-latency-only.json"
    );

    const rateLoaded = loadPresetFileWithMeta(ratePath);
    const rate = rateLoaded.preset;
    expect(rate.name).toBe("calibration-rate-only");
    expect(rate.network).toEqual({
      downloadKbps: 2500,
      uploadKbps: 800,
      rttMs: 20,
      jitterMs: 0,
      packetLossPct: 0,
    });
    expect(rate.device).toEqual({
      cpuSlowdown: 1,
      memoryMb: 2048,
      cpus: 2,
    });
    expect(rateLoaded.sourceSchemaVersion).toBe(1);
    expect(rateLoaded.verified).toBe(false);
    expect(rateLoaded.warnings.length).toBeGreaterThan(0);
    expect(rate.provenance.network.downloadKbps.basis).toBe("assumption");
    expect(rate.provenance.network.downloadKbps.notes).toContain("calibration only");

    const latLoaded = loadPresetFileWithMeta(latPath);
    const lat = latLoaded.preset;
    expect(lat.name).toBe("calibration-latency-only");
    expect(lat.network).toEqual({
      downloadKbps: 50000,
      uploadKbps: 20000,
      rttMs: 250,
      jitterMs: 0,
      packetLossPct: 0,
    });
    expect(lat.device).toEqual({
      cpuSlowdown: 1,
      memoryMb: 2048,
      cpus: 2,
    });
    expect(latLoaded.sourceSchemaVersion).toBe(1);
    expect(latLoaded.verified).toBe(false);
    expect(lat.provenance.network.downloadKbps.basis).toBe("assumption");
    expect(lat.provenance.network.downloadKbps.notes).toContain("calibration only");
  });

  it("rejects missing, invalid JSON, and schema-invalid preset files", () => {
    const dir = mkdtempSync(join(tmpdir(), "vitaltest-preset-test-"));
    tempDirs.push(dir);

    expect(() => loadPresetFile(join(dir, "missing.json"))).toThrow(
      /Failed to read preset file/
    );

    const badJson = join(dir, "bad.json");
    writeFileSync(badJson, "{not json", "utf8");
    expect(() => loadPresetFile(badJson)).toThrow(/Invalid JSON in preset file/);

    const badSchema = join(dir, "invalid-schema.json");
    writeFileSync(
      badSchema,
      JSON.stringify({ schemaVersion: 1, name: "Not Kebab" }),
      "utf8"
    );
    expect(() => loadPresetFile(badSchema)).toThrow(/Invalid preset file/);
  });

  it("enforces mutual exclusivity between --preset and --preset-file", () => {
    const base = {
      url: "http://127.0.0.1:4173/",
      passes: 3,
      warmup: 1,
      out: "./out",
      shaping: "auto",
    };

    expect(
      RunCliOptionsSchema.safeParse({ ...base, preset: "india-4g-p20" }).success
    ).toBe(true);
    expect(
      RunCliOptionsSchema.safeParse({
        ...base,
        presetFile: "fixtures/presets/calibration-rate-only.json",
      }).success
    ).toBe(true);
    expect(RunCliOptionsSchema.safeParse(base).success).toBe(false);
    expect(
      RunCliOptionsSchema.safeParse({
        ...base,
        preset: "india-4g-p20",
        presetFile: "fixtures/presets/calibration-rate-only.json",
      }).success
    ).toBe(false);
  });

  it("records custom origin and path in environment.preset", () => {
    const presetPath = resolve(
      import.meta.dirname,
      "../../../fixtures/presets/calibration-rate-only.json"
    );
    const preset = loadPresetFile(presetPath);

    const customEnv = buildEnvironmentBlock({
      preset,
      presetOrigin: "custom",
      presetPath,
      shapingMethod: "netem",
      shapingFallbackReason: null,
      appliedLimits: { memoryMb: 2048, cpus: 2, source: "cgroup-v2" },
      notApplied: [],
      shapingProbe: null,
      chromiumVersion: "1.0.0",
      cpuBenchmark: { workload: "test", runsMs: [10], medianMs: 10 },
      heapSampleIntervalMs: 100,
    });

    expect(customEnv.preset.origin).toBe("custom");
    expect(customEnv.preset.path).toBe(presetPath);
    expect(customEnv.preset.name).toBe("calibration-rate-only");

    const builtinEnv = buildEnvironmentBlock({
      preset,
      shapingMethod: "cdp-emulation",
      shapingFallbackReason: null,
      appliedLimits: { memoryMb: null, cpus: null, source: "none" },
      notApplied: [],
      shapingProbe: null,
      chromiumVersion: "1.0.0",
      cpuBenchmark: { workload: "test", runsMs: [10], medianMs: 10 },
      heapSampleIntervalMs: 100,
    });

    expect(builtinEnv.preset.origin).toBe("builtin");
    expect(builtinEnv.preset.path).toBeNull();
  });
});
