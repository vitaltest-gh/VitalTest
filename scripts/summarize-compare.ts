import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  formatAaSummaryMarkdown,
  formatAbSummaryMarkdown,
  loadAaEntries,
  loadAbEntries,
  summarizeAa,
  summarizeAb,
} from "../packages/runner/src/compareSummary.js";

function parseArg(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return null;
  return process.argv[idx + 1] ?? null;
}

const mode = parseArg("--mode");
const dirArg = parseArg("--dir");
const outJsonArg = parseArg("--json");

if ((mode !== "aa" && mode !== "ab") || !dirArg) {
  console.error("Usage: tsx scripts/summarize-compare.ts --mode aa|ab --dir <outDir> [--json <path>]");
  process.exit(1);
}

const dir = resolve(dirArg);
if (mode === "aa") {
  const summaries = summarizeAa(loadAaEntries(dir));
  if (outJsonArg) {
    writeFileSync(resolve(outJsonArg), `${JSON.stringify(summaries, null, 2)}\n`, "utf8");
  } else {
    writeFileSync(join(dir, "summary.json"), `${JSON.stringify(summaries, null, 2)}\n`, "utf8");
  }
  process.stdout.write(formatAaSummaryMarkdown(summaries));
} else {
  const summaries = summarizeAb(loadAbEntries(dir));
  if (outJsonArg) {
    writeFileSync(resolve(outJsonArg), `${JSON.stringify(summaries, null, 2)}\n`, "utf8");
  } else {
    writeFileSync(join(dir, "summary.json"), `${JSON.stringify(summaries, null, 2)}\n`, "utf8");
  }
  process.stdout.write(formatAbSummaryMarkdown(summaries));
}
