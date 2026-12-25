import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FALSE_ALARM_THRESHOLDS } from "../packages/runner/src/flakeAnalysis.js";
import {
  analyzeSensitivityCondition,
  formatSensitivityMarkdown,
  loadSensitivityFromDir,
  SENSITIVITY_CONDITIONS,
  SENSITIVITY_VARIANTS,
  type SensitivityReport,
} from "../packages/runner/src/sensitivityAnalysis.js";

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

const args = process.argv.slice(2);
const baseDir = getArg(args, "--dir") ?? "out/sensitivity";
const condsRaw = getArg(args, "--conditions");
const varsRaw = getArg(args, "--variants");
const conditions = condsRaw
  ? condsRaw.split(",").map((s) => s.trim()).filter(Boolean)
  : SENSITIVITY_CONDITIONS;
const variants = varsRaw
  ? varsRaw.split(",").map((s) => s.trim()).filter(Boolean)
  : SENSITIVITY_VARIANTS;

const loaded = loadSensitivityFromDir(baseDir, conditions, variants);
const report: SensitivityReport = {
  generatedAt: new Date().toISOString(),
  thresholds: [...FALSE_ALARM_THRESHOLDS],
  conditions: loaded.map(({ condition, baseRuns, variantRuns }) =>
    analyzeSensitivityCondition(condition, baseRuns, variantRuns, FALSE_ALARM_THRESHOLDS)
  ),
};

mkdirSync(baseDir, { recursive: true });
const md = formatSensitivityMarkdown(report);
writeFileSync(join(baseDir, "analysis.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
writeFileSync(join(baseDir, "report.md"), md, "utf8");
process.stdout.write(md);
