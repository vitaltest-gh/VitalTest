import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Octokit } from "@octokit/rest";
import { redactSecrets, upsertComment } from "./comment.js";
import { renderComment, type CompareResultInput } from "./render.js";

function parseFlag(args: readonly string[], flag: string): string | null {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return null;
  return args[idx + 1] ?? null;
}

function loadCompareFile(filePath: string): CompareResultInput {
  const abs = resolve(filePath);
  const parsed = JSON.parse(readFileSync(abs, "utf8")) as unknown;
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("overallVerdict" in parsed) ||
    !("metrics" in parsed) ||
    !("environment" in parsed)
  ) {
    throw new Error(`Invalid compare.json at "${filePath}": missing required fields.`);
  }
  return parsed as CompareResultInput;
}

async function main() {
  const [command, fileArg, ...rest] = process.argv.slice(2);
  if (command === "render" && fileArg) {
    const compare = loadCompareFile(fileArg);
    const markdown = renderComment(compare);
    const outFile = parseFlag(rest, "--out");
    if (outFile) {
      writeFileSync(resolve(outFile), markdown, "utf8");
      console.log(`Rendered comment (${markdown.length} chars) -> ${outFile}`);
    } else {
      process.stdout.write(markdown);
    }
    return;
  }

  if (command === "comment" && fileArg) {
    const repoArg = parseFlag(rest, "--repo");
    const prArg = parseFlag(rest, "--pr");
    const dryRun = rest.includes("--dry-run");
    if (!repoArg || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoArg)) {
      throw new Error("Provide --repo <owner/name>.");
    }
    const issueNumber = Number.parseInt(prArg ?? "", 10);
    if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
      throw new Error("Provide --pr <positive integer>.");
    }
    const [owner, repo] = repoArg.split("/") as [string, string];
    const token = process.env.GITHUB_TOKEN ?? "";
    const secrets = token ? [token] : [];

    if (!dryRun && !token) {
      throw new Error("GITHUB_TOKEN environment variable is required (or pass --dry-run).");
    }

    const compare = loadCompareFile(fileArg);
    const body = renderComment(compare);
    const octokit = new Octokit({ auth: token || undefined });

    const res = await upsertComment({
      octokit,
      owner,
      repo,
      issueNumber,
      body,
      dryRun,
      secrets,
    });

    if (res.action === "fallback-summary") {
      console.error(res.reason ?? "Fell back to job summary after 403.");
      process.exitCode = 0;
    }
    return;
  }

  console.error(
    "Usage:\n  action render <compare.json> [--out <file>]\n  action comment <compare.json> --repo <owner/name> --pr <N> [--dry-run]"
  );
  process.exitCode = 1;
}

main().catch((error) => {
  const token = process.env.GITHUB_TOKEN ?? "";
  const msg = error instanceof Error ? error.message : String(error);
  console.error(`Error: ${redactSecrets(msg, token ? [token] : [])}`);
  process.exitCode = 1;
});
