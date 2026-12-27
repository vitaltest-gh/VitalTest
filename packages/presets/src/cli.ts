import { isPresetVerified, listPresets, loadPresetWithMeta } from "./index.js";

const [command, name] = process.argv.slice(2);

if (command !== "show" || !name) {
  const validNames = listPresets();
  console.error(
    `Usage: show <name>\nValid presets: ${validNames.join(", ")}`
  );
  process.exit(1);
}

try {
  const { preset } = loadPresetWithMeta(name);
  console.log(JSON.stringify({ ...preset, verified: isPresetVerified(preset) }, null, 2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exit(1);
}
