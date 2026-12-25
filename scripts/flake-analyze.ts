import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  analyzeConditionRuns,
  buildJobMetadata,
  FALSE_ALARM_THRESHOLDS,
  formatFlakeMarkdown,
  loadConditionRunsFromDir,
  type FlakeAnalysisReport,
} from "../packages/runner/src/flakeAnalysis.js";

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

const args = process.argv.slice(2);
const baseDir = getArg(args, "--dir") ?? "out/flake";
const conditionsRaw = getArg(args, "--conditions");
const conditions = conditionsRaw
  ? conditionsRaw.split(",").map((s) => s.trim()).filter(Boolean)
  : undefined;

const loaded = loadConditionRunsFromDir(baseDir, conditions);
const report: FlakeAnalysisReport = {
  generatedAt: new Date().toISOString(),
  job: buildJobMetadata(loaded),
  thresholds: [...FALSE_ALARM_THRESHOLDS],
  conditions: loaded.map(({ condition, runs }) =>
    analyzeConditionRuns(condition, runs, FALSE_ALARM_THRESHOLDS)
  ),
};

mkdirSync(baseDir, { recursive: true });
const jsonPath = join(baseDir, "analysis.json");
const mdPath = join(baseDir, "report.md");
const markdown = formatFlakeMarkdown(report);

writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
writeFileSync(mdPath, markdown, "utf8");
process.stdout.write(markdown);
