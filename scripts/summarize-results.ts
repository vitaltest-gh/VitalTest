import { summarizeResultsEntries } from "../packages/runner/src/summarizeResults.js";

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error(
    "Usage: tsx scripts/summarize-results.ts <label=path/to/results.json> [...]"
  );
  process.exit(1);
}

const entries = args.map((arg) => {
  const eq = arg.indexOf("=");
  if (eq === -1) {
    return { label: arg, path: arg };
  }
  return { label: arg.slice(0, eq), path: arg.slice(eq + 1) };
});

process.stdout.write(summarizeResultsEntries(entries));
