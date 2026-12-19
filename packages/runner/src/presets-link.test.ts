import { describe, expect, it } from "vitest";
import { loadPreset } from "@vitaltest/presets";

describe("workspace link to @vitaltest/presets", () => {
  it("loads tier3-patchy-4g via the workspace symlink", () => {
    const preset = loadPreset("tier3-patchy-4g");
    expect(preset.name).toBe("tier3-patchy-4g");
    expect(preset.schemaVersion).toBe(1);
    expect(preset.network.rttMs).toBe(250);
  });
});
