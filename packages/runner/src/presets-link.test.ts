import { describe, expect, it } from "vitest";
import { DEFAULT_PRESET, loadPreset } from "@vitaltest/presets";

describe("workspace link to @vitaltest/presets", () => {
  it("loads default preset india-4g-p20 via the workspace symlink", () => {
    const preset = loadPreset(DEFAULT_PRESET);
    expect(preset.name).toBe("india-4g-p20");
    expect(preset.schemaVersion).toBe(2);
    expect(preset.network.rttMs).toBe(150);
    expect(preset.network.packetLossPct).toBe(0);
  });
});
