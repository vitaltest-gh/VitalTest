import { readFileSync, writeFileSync } from "node:fs";
import {
  compareFlakeReports,
  formatFlakeComparisonMarkdown,
  type FlakeAnalysisReport,
} from "../packages/runner/src/flakeAnalysis.js";

const args = process.argv.slice(2);
const positional: string[] = [];
let outPath: string | undefined;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--out" && i + 1 < args.length) {
    outPath = args[i + 1];
    i += 1;
  } else {
    positional.push(args[i]!);
  }
}

if (positional.length !== 2) {
  console.error(
    "Usage: tsx scripts/flake-compare.ts <analysisA.json> <analysisB.json> [--out report.md]"
  );
  process.exit(1);
}

const [pathA, pathB] = positional;
const reportA = JSON.parse(readFileSync(pathA!, "utf8")) as FlakeAnalysisReport;
const reportB = JSON.parse(readFileSync(pathB!, "utf8")) as FlakeAnalysisReport;
const comparison = compareFlakeReports(reportA, reportB, pathA!, pathB!);
const md = formatFlakeComparisonMarkdown(comparison);

if (outPath) {
  writeFileSync(outPath, md, "utf8");
}
process.stdout.write(md);
