/**
 * Composite Action orchestrator for VitalTest (Step 2.2a).
 *
 * Security & reliability guarantees:
 * - Reads all inputs from environment variables only; validates strictly with Zod.
 * - Rejects non-http(s) URLs (`file:`, `data:`, `javascript:`, etc.).
 * - Invokes every subprocess with `spawn(cmd, argsArray, { shell: false })` — never a shell string.
 * - Masks every header value and token via `::add-mask::` before running anything else.
 * - Uses a dedicated per-run Docker bridge network (never `--network host`).
 * - Passes headers into Docker via a `0600` temporary env-file (never CLI args, never echoed).
 * - Cleans up containers, qdisc rules, Docker network, and temp env-file in `finally`
 *   and on `SIGINT`/`SIGTERM`.
 * - On ANY error: emits a neutral `"VitalTest could not run: <redacted reason>"` report
 *   (comment + `$GITHUB_STEP_SUMMARY`) and exits `0` (advisory only).
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as core from "@actions/core";
import { Octokit } from "@octokit/rest";
import { z } from "zod";
import { redactSecrets, upsertComment, type OctokitLike } from "./comment.js";
import { escapePageText } from "./escape.js";
import { renderComment, REPORT_MARKER, type CompareResultInput } from "./render.js";
import { validateTargetUrlWithDns, type DnsLookupAllFn } from "./ssrf.js";

const ORPHAN_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const LABEL_KEY = "vitaltest.run";

export const RUNNER_IMAGE = "vitaltest-runner:1.65.2";
export const DEFAULT_PRESET = "india-4g-p20";
const PRESETS_REL_DIR = join("packages", "presets", "src", "presets");
const STATIC_PORT = 8080;
const PROBE_PATH = "/__vitaltest/probe.bin";
const STATIC_READY_TIMEOUT_MS = 30_000;
const STATIC_READY_POLL_MS = 250;
const DEFAULT_MAX_MINUTES = 20;

export const ImageDigestSchema = z.strictObject({
  image: z.string().min(1),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  version: z.string().min(1),
  builtFromSha: z.string().min(7),
  createdAt: z.string().min(1),
});
export type ImageDigestPin = z.infer<typeof ImageDigestSchema>;

const HttpUrlSchema = z.string().refine(
  (value) => {
    try {
      const parsed = new URL(value);
      return (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        parsed.username === "" &&
        parsed.password === ""
      );
    } catch {
      return false;
    }
  },
  {
    message:
      "URL must use http:// or https:// protocol only and must not include userinfo.",
  }
);

function parseOptionalBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === "true" || norm === "1" || norm === "yes") return true;
  if (norm === "false" || norm === "0" || norm === "no") return false;
  throw new Error(`Invalid boolean value "${raw}": expected "true" or "false".`);
}

export function parseMultilineHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || raw.trim().length === 0) return out;
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) {
      throw new Error(`Invalid header entry on line ${i + 1}: expected "Name: value".`);
    }
    const name = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) {
      throw new Error(`Invalid HTTP header name on line ${i + 1}: "${name}".`);
    }
    if (/[\r\n]/.test(value)) {
      throw new Error(`Invalid HTTP header value on line ${i + 1} for "${name}".`);
    }
    out[name] = value;
  }
  return out;
}

export function redactActionText(
  text: string,
  secretValues: readonly string[] = []
): string {
  let out = redactSecrets(text, secretValues);
  out = out.replaceAll(
    /([?&](?:[^=&\s]*(?:key|token|secret|auth|sig|signature|password)[^=&\s]*)=)([^&#\s"'<>)]*)/gi,
    "$1REDACTED"
  );
  out = out.replaceAll(
    /((?:^|[\s;,])(?:key|token|secret|auth|sig|signature|password)\s*[=:]\s*)([^\s"'<>),;]+)/gi,
    "$1[REDACTED]"
  );
  return out;
}

const RawEnvSchema = z.strictObject({
  baseUrl: z.string().optional(),
  headUrl: z.string().optional(),
  baseDir: z.string().optional(),
  headDir: z.string().optional(),
  flow: z.string().optional(),
  preset: z.string().optional(),
  presetFile: z.string().optional(),
  pairs: z.coerce.number().int().min(1).max(100),
  shaping: z.enum(["auto", "netem", "cdp", "none"]),
  imageMode: z.enum(["pinned", "local"]).optional(),
  maxMinutes: z.coerce.number().finite().positive().max(240),
  headersRaw: z.string().optional(),
  headerOriginsRaw: z.string().optional(),
  allowPrivateTargets: z.boolean(),
  showTitles: z.boolean(),
  blockRequestsRaw: z.string().optional(),
  blockDefaults: z.boolean(),
  githubToken: z.string().optional(),
  comment: z.boolean(),
  showUrls: z.boolean(),
  uploadReports: z.boolean(),
  uploadHar: z.boolean(),
  baseRef: z.string().optional(),
  headRef: z.string().optional(),
  runUrl: z.string().optional(),
  dryRun: z.boolean(),
});

export interface ParsedActionInputs {
  mode: "url" | "static";
  baseUrl?: string;
  headUrl?: string;
  baseDir?: string;
  headDir?: string;
  flow?: string;
  preset?: string;
  presetFile?: string;
  pairs: number;
  shaping: "auto" | "netem" | "cdp" | "none";
  imageMode?: "pinned" | "local";
  maxMinutes: number;
  headers: Record<string, string>;
  headerOrigins: string[];
  allowPrivateTargets: boolean;
  showTitles: boolean;
  blockRequests: string[];
  blockDefaults: boolean;
  githubToken: string;
  comment: boolean;
  showUrls: boolean;
  uploadReports: boolean;
  uploadHar: boolean;
  baseRef?: string;
  headRef?: string;
  runUrl?: string;
  dryRun: boolean;
}

function emptyToUndefined(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readEventMetadata(env: Record<string, string | undefined>): {
  baseRef?: string;
  headRef?: string;
  prNumber?: number;
  repoPrivate?: boolean;
} {
  const eventPath = emptyToUndefined(env.GITHUB_EVENT_PATH);
  if (!eventPath || !existsSync(eventPath)) return {};
  try {
    const data = JSON.parse(readFileSync(eventPath, "utf8")) as {
      pull_request?: {
        number?: number;
        base?: { sha?: string };
        head?: { sha?: string };
      };
      repository?: {
        private?: boolean;
      };
    };
    return {
      baseRef: emptyToUndefined(data.pull_request?.base?.sha),
      headRef: emptyToUndefined(data.pull_request?.head?.sha),
      prNumber:
        typeof data.pull_request?.number === "number" &&
        Number.isInteger(data.pull_request.number) &&
        data.pull_request.number > 0
          ? data.pull_request.number
          : undefined,
      repoPrivate:
        typeof data.repository?.private === "boolean"
          ? data.repository.private
          : undefined,
    };
  } catch {
    return {};
  }
}

export function parseActionInputs(
  env: Record<string, string | undefined>
): { inputs: ParsedActionInputs; prNumber?: number } {
  const eventMeta = readEventMetadata(env);
  const repoPrivateRaw = parseOptionalBool(env.REPO_PRIVATE);
  const isPrivate = repoPrivateRaw ?? eventMeta.repoPrivate ?? false;

  const parsed = RawEnvSchema.parse({
    baseUrl: emptyToUndefined(env.INPUT_BASE_URL),
    headUrl: emptyToUndefined(env.INPUT_HEAD_URL),
    baseDir: emptyToUndefined(env.INPUT_BASE_DIR),
    headDir: emptyToUndefined(env.INPUT_HEAD_DIR),
    flow: emptyToUndefined(env.INPUT_FLOW),
    preset: emptyToUndefined(env.INPUT_PRESET),
    presetFile: emptyToUndefined(env.INPUT_PRESET_FILE),
    pairs: emptyToUndefined(env.INPUT_PAIRS) ?? "3",
    shaping: emptyToUndefined(env.INPUT_SHAPING) ?? "auto",
    imageMode: emptyToUndefined(env.INPUT_IMAGE_MODE) as "pinned" | "local" | undefined,
    maxMinutes: emptyToUndefined(env.INPUT_MAX_MINUTES) ?? String(DEFAULT_MAX_MINUTES),
    headersRaw: env.INPUT_HEADERS,
    headerOriginsRaw: emptyToUndefined(env.INPUT_HEADER_ORIGINS),
    allowPrivateTargets: parseOptionalBool(env.INPUT_ALLOW_PRIVATE_TARGETS) ?? false,
    showTitles: parseOptionalBool(env.INPUT_SHOW_TITLES) ?? false,
    blockRequestsRaw: env.INPUT_BLOCK_REQUESTS,
    blockDefaults: parseOptionalBool(env.INPUT_BLOCK_DEFAULTS) ?? true,
    githubToken: env.INPUT_GITHUB_TOKEN ?? env.GITHUB_TOKEN ?? "",
    comment: parseOptionalBool(env.INPUT_COMMENT) ?? true,
    showUrls: parseOptionalBool(env.INPUT_SHOW_URLS) ?? isPrivate,
    uploadReports: parseOptionalBool(env.INPUT_UPLOAD_REPORTS) ?? true,
    uploadHar: parseOptionalBool(env.INPUT_UPLOAD_HAR) ?? false,
    baseRef:
      emptyToUndefined(env.INPUT_BASE_REF) ??
      (emptyToUndefined(env.INPUT_BASE_URL) ? undefined : eventMeta.baseRef),
    headRef: emptyToUndefined(env.INPUT_HEAD_REF) ?? eventMeta.headRef,
    runUrl:
      emptyToUndefined(env.INPUT_RUN_URL) ??
      (env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
        ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
        : undefined),
    dryRun: parseOptionalBool(env.VITALTEST_DRY_RUN) ?? false,
  });

  const hasAnyUrl = Boolean(parsed.baseUrl || parsed.headUrl);
  const hasAnyDir = Boolean(parsed.baseDir || parsed.headDir);
  if (hasAnyUrl && hasAnyDir) {
    throw new Error(
      "URL inputs (base-url/head-url) and static directory inputs (base-dir/head-dir) are mutually exclusive."
    );
  }
  if (!hasAnyUrl && !hasAnyDir) {
    throw new Error(
      "Provide either base-url + head-url OR base-dir + head-dir."
    );
  }

  let mode: "url" | "static";
  let defaultOrigins: string[];
  if (hasAnyUrl) {
    if (!parsed.baseUrl || !parsed.headUrl) {
      throw new Error("Both base-url and head-url are required in URL mode.");
    }
    HttpUrlSchema.parse(parsed.baseUrl);
    HttpUrlSchema.parse(parsed.headUrl);
    mode = "url";
    defaultOrigins = [
      ...new Set([new URL(parsed.baseUrl).origin, new URL(parsed.headUrl).origin]),
    ];
  } else {
    if (!parsed.baseDir || !parsed.headDir) {
      throw new Error("Both base-dir and head-dir are required in static mode.");
    }
    mode = "static";
    defaultOrigins = [`http://base:${STATIC_PORT}`, `http://head:${STATIC_PORT}`];
  }

  if (parsed.preset && parsed.presetFile) {
    throw new Error("preset and preset-file are mutually exclusive; provide only one.");
  }
  const effectivePreset =
    parsed.preset ?? (parsed.presetFile ? undefined : DEFAULT_PRESET);

  const headers = parseMultilineHeaders(parsed.headersRaw);
  let headerOrigins: string[];
  if (Object.keys(headers).length > 0 && !parsed.headerOriginsRaw) {
    throw new Error(
      "header-origins is required when headers is set (no default origins are allowed for secret headers)."
    );
  }
  if (parsed.headerOriginsRaw) {
    headerOrigins = [
      ...new Set(
        parsed.headerOriginsRaw
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((token) => {
            const valid = HttpUrlSchema.parse(token);
            return new URL(valid).origin;
          })
      ),
    ];
  } else {
    headerOrigins = defaultOrigins;
  }

  return {
    inputs: {
      mode,
      baseUrl: parsed.baseUrl,
      headUrl: parsed.headUrl,
      baseDir: parsed.baseDir,
      headDir: parsed.headDir,
      flow: parsed.flow,
      preset: effectivePreset,
      presetFile: parsed.presetFile,
      pairs: parsed.pairs,
      shaping: parsed.shaping,
      imageMode: parsed.imageMode,
      maxMinutes: parsed.maxMinutes,
      headers,
      headerOrigins,
      allowPrivateTargets: parsed.allowPrivateTargets,
      showTitles: parsed.showTitles,
      blockRequests: (parsed.blockRequestsRaw ?? "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#")),
      blockDefaults: parsed.blockDefaults,
      githubToken: parsed.githubToken ?? "",
      comment: parsed.comment,
      showUrls: parsed.showUrls,
      uploadReports: parsed.uploadReports,
      uploadHar: parsed.uploadHar,
      baseRef: parsed.baseRef,
      headRef: parsed.headRef,
      runUrl: parsed.runUrl,
      dryRun: parsed.dryRun,
    },
    prNumber:
      eventMeta.prNumber ??
      (env.INPUT_PR_NUMBER && /^\d+$/.test(env.INPUT_PR_NUMBER)
        ? Number.parseInt(env.INPUT_PR_NUMBER, 10)
        : undefined),
  };
}

export interface SpawnResult {
  status: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  opts?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }
) => Promise<SpawnResult>;

export const defaultSpawn: SpawnFn = (command, args, opts) =>
  new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, [...args], {
      cwd: opts?.cwd,
      env: opts?.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 3_000).unref();
      }, Math.max(0, opts.timeoutMs));
    }
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolvePromise({ status: code ?? 1, stdout, stderr, timedOut });
    });
  });

function formatErrorReason(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues
      .map((i) => {
        const p = i.path.join(".");
        return p ? `${p}: ${i.message}` : i.message;
      })
      .join("; ");
  }
  return error instanceof Error ? error.message : String(error);
}

function formatNeutralErrorComment(
  rawReason: string,
  secretValues: readonly string[]
): string {
  const safeReason =
    redactActionText(rawReason, secretValues)
      .split(/\r?\n/)[0]
      ?.trim() || "unexpected error";
  const body = safeReason.startsWith("VitalTest could not ")
    ? safeReason
    : `VitalTest could not run: ${safeReason}`;
  return `${REPORT_MARKER}\n\n## VitalTest could not run\n\n${body}\n\n_Advisory only — this check exited 0 so it does not block merging._\n`;
}

function formatPhaseTimingsSummary(
  timingsMs: Record<string, number | undefined>
): string {
  const rows = Object.entries(timingsMs)
    .filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]))
    .map(([label, ms]) => `| ${label} | ${(ms / 1000).toFixed(1)} s |`);
  if (rows.length === 0) return "";
  return [
    "",
    "<details>",
    "<summary>Phase timings</summary>",
    "",
    "| Phase | Duration |",
    "|---|---:|",
    ...rows,
    "",
    "</details>",
    "",
  ].join("\n");
}

export function listBuiltinPresets(actionRoot: string): string[] {
  const dir = resolve(actionRoot, PRESETS_REL_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length))
    .sort();
}

export function resolveFlowPath(flowInput: string, workspaceDir: string): string {
  const rootAbs = resolve(workspaceDir);
  const candidate = resolve(rootAbs, flowInput);
  const rel = relative(rootAbs, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(
      `flow path "${flowInput}" escapes GITHUB_WORKSPACE (${rootAbs}).`
    );
  }
  if (!existsSync(candidate)) {
    throw new Error(`flow file does not exist in workspace: ${flowInput}`);
  }
  const rootReal = realpathSync(rootAbs);
  const candidateReal = realpathSync(candidate);
  const relReal = relative(rootReal, candidateReal);
  if (relReal.startsWith("..") || isAbsolute(relReal)) {
    throw new Error(
      `flow path "${flowInput}" resolves via symlink outside GITHUB_WORKSPACE (${rootAbs}).`
    );
  }
  return candidateReal;
}

export function rewriteFlowForTarget(
  rawFlowJson: string,
  targetOrigin: string
): string {
  const parsed = JSON.parse(rawFlowJson) as {
    name?: unknown;
    steps?: Array<{ type?: unknown; url?: unknown }>;
  };
  if (!parsed || !Array.isArray(parsed.steps)) {
    throw new Error("Invalid flow JSON: expected a 'steps' array.");
  }
  const target = new URL(targetOrigin);
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new Error(`Invalid target URL "${targetOrigin}": must use http:// or https://.`);
  }
  if (target.username !== "" || target.password !== "") {
    throw new Error(`Invalid target URL "${targetOrigin}": embedded userinfo is not allowed.`);
  }

  let firstAbsoluteOrigin: string | null = null;
  for (let i = 0; i < parsed.steps.length; i += 1) {
    const step = parsed.steps[i];
    if (step && step.type === "goto" && typeof step.url === "string" && !step.url.startsWith("/")) {
      const stepUrl = new URL(step.url);
      if (stepUrl.username !== "" || stepUrl.password !== "") {
        throw new Error(
          `Invalid flow step ${i + 1} (goto): embedded userinfo (user:pass@host) is not allowed.`
        );
      }
      if (firstAbsoluteOrigin === null) {
        firstAbsoluteOrigin = stepUrl.origin;
      }
    }
  }

  const updatedSteps = parsed.steps.map((step, i) => {
    if (step && step.type === "goto" && typeof step.url === "string") {
      if (step.url.startsWith("/")) {
        if (step.url.startsWith("//")) {
          throw new Error(
            `Invalid flow step ${i + 1} (goto): protocol-relative URL "${step.url}" is not allowed.`
          );
        }
        return { ...step, url: new URL(step.url, target.origin).toString() };
      }
      const stepUrl = new URL(step.url);
      if (firstAbsoluteOrigin && stepUrl.origin !== firstAbsoluteOrigin) {
        throw new Error(
          `Invalid flow step ${i + 1} (goto "${step.url}"): origin "${stepUrl.origin}" does not match the flow's first goto origin "${firstAbsoluteOrigin}". Use a relative path starting with "/" instead.`
        );
      }
      stepUrl.protocol = target.protocol;
      stepUrl.hostname = target.hostname;
      stepUrl.port = target.port;
      return { ...step, url: stepUrl.toString() };
    }
    return step;
  });
  return JSON.stringify({ ...parsed, steps: updatedSteps }, null, 2);
}

function readPresetLimits(
  presetName: string | undefined,
  presetFile: string | undefined,
  cwd: string,
  actionRoot: string
): { memoryMb: number; cpus: number } {
  const candidates: string[] = [];
  if (presetFile) {
    candidates.push(resolve(cwd, presetFile), resolve(actionRoot, presetFile));
  } else if (presetName) {
    candidates.push(
      resolve(actionRoot, PRESETS_REL_DIR, `${presetName}.json`)
    );
  }
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const json = JSON.parse(readFileSync(path, "utf8")) as {
        device?: { memoryMb?: number; cpus?: number };
      };
      const memoryMb = json.device?.memoryMb;
      const cpus = json.device?.cpus;
      if (
        typeof memoryMb === "number" &&
        memoryMb > 0 &&
        typeof cpus === "number" &&
        cpus > 0
      ) {
        return { memoryMb: Math.round(memoryMb), cpus };
      }
    } catch {
      // Fall through to defaults.
    }
  }
  return { memoryMb: 2048, cpus: 2 };
}

function writeEnvFile(
  tempDir: string,
  headers: Record<string, string>,
  headerOrigins: readonly string[]
): string {
  const envFilePath = join(tempDir, "vitaltest-headers.env");
  // Docker --env-file is strictly line-oriented and does not support multiline values.
  // Encode headers as single-line base64 JSON in this 0600 temp file (deleted in finally).
  const headersB64 = Buffer.from(JSON.stringify(headers), "utf8").toString("base64");
  const content = [
    `VITALTEST_HEADERS_B64=${headersB64}`,
    `VITALTEST_HEADER_ORIGINS=${headerOrigins.join(",")}`,
    "",
  ].join("\n");
  writeFileSync(envFilePath, content, { mode: 0o600 });
  chmodSync(envFilePath, 0o600);
  return envFilePath;
}

export interface RunActionDeps {
  env: Record<string, string | undefined>;
  cwd: string;
  actionRoot: string;
  outDir?: string;
  spawnFn?: SpawnFn;
  octokitFactory?: (token: string) => OctokitLike;
  maskSecret?: (value: string) => void;
  writeSummary?: (markdown: string) => void;
  setOutput?: (name: string, value: string) => void;
  logger?: (line: string) => void;
  nowFn?: () => number;
  runId?: string;
  readyTimeoutMs?: number;
  readyPollMs?: number;
  dnsLookupAll?: DnsLookupAllFn;
}

export interface RunActionResult {
  exitCode: number;
  verdict: string;
  commentUrl: string | null;
  outDir: string;
  markdown: string;
  error?: string;
}

export async function runActionOrchestrator(
  deps: RunActionDeps
): Promise<RunActionResult> {
  const spawnFn = deps.spawnFn ?? defaultSpawn;
  const nowFn = deps.nowFn ?? (() => Date.now());
  const maskSecret = deps.maskSecret ?? ((v: string) => core.setSecret(v));
  const setOutput = deps.setOutput ?? ((k: string, v: string) => core.setOutput(k, v));
  const rawLog = deps.logger ?? ((line: string) => console.log(line));
  const writeSummary =
    deps.writeSummary ??
    ((md: string) => {
      const summaryPath = deps.env.GITHUB_STEP_SUMMARY;
      if (summaryPath) {
        appendFileSync(summaryPath, `${md}\n`, "utf8");
      }
    });

  const secretValues: string[] = [];
  const log = (line: string) => rawLog(redactActionText(line, secretValues));
  const startWallMs = nowFn();
  const phaseTimingsMs: Record<string, number | undefined> = {};
  let maxMinutesLimit = DEFAULT_MAX_MINUTES;
  const assertWithinBudget = (phaseName: string) => {
    const elapsedMs = nowFn() - startWallMs;
    if (elapsedMs >= maxMinutesLimit * 60_000) {
      throw new Error(
        `VitalTest could not finish within ${maxMinutesLimit} minutes (exceeded during ${phaseName}).`
      );
    }
    return Math.max(1, maxMinutesLimit * 60_000 - elapsedMs);
  };

  // Mask token immediately before any parsing could throw or log.
  const initialToken = deps.env.INPUT_GITHUB_TOKEN ?? deps.env.GITHUB_TOKEN ?? "";
  if (initialToken) {
    secretValues.push(initialToken);
    maskSecret(initialToken);
  }

  const outDir = resolve(
    deps.outDir ?? join(deps.cwd, "out", `vitaltest-${deps.runId ?? nowFn()}`)
  );
  mkdirSync(outDir, { recursive: true });
  // Keep CAP_DAC_OVERRIDE dropped (--cap-drop ALL --cap-add NET_ADMIN): allow container UID 0
  // to write artifacts into the host-created per-run output directory without adding CAP_DAC_OVERRIDE.
  // Secret header env-files live in a separate 0700/0600 temp directory, never inside outDir.
  chmodSync(outDir, 0o777);
  setOutput("out-dir", outDir);

  const runId = (deps.runId ?? randomBytes(4).toString("hex")).replace(/[^a-zA-Z0-9_-]/g, "");
  const networkName = `vitaltest-${runId}`;
  const baseContainer = `vitaltest-base-${runId}`;
  const headContainer = `vitaltest-head-${runId}`;
  const probeContainer = `vitaltest-probe-${runId}`;
  const runnerContainer = `vitaltest-runner-${runId}`;
  let networkCreated = false;
  let baseStarted = false;
  let headStarted = false;
  let probeStarted = false;
  let runnerStarted = false;
  let tempEnvDir: string | null = null;
  let prNumber: number | undefined;
  let shouldComment = true;
  let dryRun = deps.env.VITALTEST_DRY_RUN === "true";
  let githubToken = initialToken;
  let repoSlug = deps.env.GITHUB_REPOSITORY ?? "";

  const publishReport = async (
    markdown: string
  ): Promise<{ commentUrl: string | null; commentStatus: string }> => {
    const safeMd = redactActionText(markdown, secretValues);
    writeSummary(safeMd);
    if (!shouldComment) return { commentUrl: null, commentStatus: "skipped" };
    if (!dryRun && (!repoSlug || !prNumber || !githubToken)) {
      log("Skipping PR comment: missing GITHUB_REPOSITORY, PR number, or token (summary written).");
      return { commentUrl: null, commentStatus: "skipped" };
    }
    const [owner, repo] = (repoSlug || "owner/repo").split("/") as [string, string];
    const targetPr = prNumber ?? 0;
    const octokit = (
      deps.octokitFactory ?? ((token: string) => new Octokit({ auth: token }))
    )(githubToken);
    try {
      const res = await upsertComment({
        octokit,
        owner,
        repo,
        issueNumber: targetPr,
        body: safeMd,
        dryRun,
        secrets: secretValues,
        logger: log,
      });
      if (res.action === "fallback-summary") {
        writeSummary(
          `\n> _PR comment skipped (${escapePageText(res.reason ?? "GitHub API unavailable")}); report shown above in job summary._\n`
        );
        return { commentUrl: null, commentStatus: "fallback-summary" };
      }
      return { commentUrl: res.commentUrl, commentStatus: res.action };
    } catch (postErr) {
      const msg = postErr instanceof Error ? postErr.message : String(postErr);
      log(`Failed to publish PR comment (summary written): ${msg}`);
      writeSummary(
        `\n> _PR comment failed (${escapePageText(redactActionText(msg, secretValues))}); report shown above in job summary._\n`
      );
      return { commentUrl: null, commentStatus: "error" };
    }
  };

  const sweepStaleDockerResources = async () => {
    const cutoffMs = nowFn() - ORPHAN_MAX_AGE_MS;
    const psRes = await spawnFn("docker", [
      "ps",
      "-a",
      "--filter",
      `label=${LABEL_KEY}`,
      "--format",
      "{{.ID}}\t{{.CreatedAt}}",
    ]).catch(() => ({ status: 1, stdout: "", stderr: "" }));
    if (psRes.status === 0 && psRes.stdout.trim()) {
      for (const line of psRes.stdout.trim().split(/\r?\n/)) {
        const [id, createdRaw] = line.split("\t");
        if (!id || !createdRaw) continue;
        const createdMs = Date.parse(createdRaw.replace(" +0000 UTC", "Z"));
        if (Number.isFinite(createdMs) && createdMs < cutoffMs) {
          await spawnFn("docker", ["rm", "-f", id]).catch(() => {});
        }
      }
    }
    const netRes = await spawnFn("docker", [
      "network",
      "ls",
      "--filter",
      `label=${LABEL_KEY}`,
      "--format",
      "{{.ID}}\t{{.CreatedAt}}",
    ]).catch(() => ({ status: 1, stdout: "", stderr: "" }));
    if (netRes.status === 0 && netRes.stdout.trim()) {
      for (const line of netRes.stdout.trim().split(/\r?\n/)) {
        const [id, createdRaw] = line.split("\t");
        if (!id || !createdRaw) continue;
        const createdMs = Date.parse(createdRaw.replace(" +0000 UTC", "Z"));
        if (Number.isFinite(createdMs) && createdMs < cutoffMs) {
          await spawnFn("docker", ["network", "rm", id]).catch(() => {});
        }
      }
    }
  };

  const cleanup = async () => {
    if (runnerStarted) {
      // Best-effort qdisc teardown inside runner container before removing it.
      await spawnFn("docker", [
        "exec",
        runnerContainer,
        "tc",
        "qdisc",
        "del",
        "dev",
        "eth0",
        "root",
      ]).catch(() => {});
      await spawnFn("docker", [
        "exec",
        runnerContainer,
        "tc",
        "qdisc",
        "del",
        "dev",
        "eth0",
        "ingress",
      ]).catch(() => {});
      await spawnFn("docker", [
        "exec",
        runnerContainer,
        "ip",
        "link",
        "del",
        "ifb0",
      ]).catch(() => {});
      await spawnFn("docker", ["rm", "-f", runnerContainer]).catch(() => {});
      runnerStarted = false;
    }
    if (baseStarted) {
      await spawnFn("docker", ["rm", "-f", baseContainer]).catch(() => {});
      baseStarted = false;
    }
    if (headStarted) {
      await spawnFn("docker", ["rm", "-f", headContainer]).catch(() => {});
      headStarted = false;
    }
    if (probeStarted) {
      await spawnFn("docker", ["rm", "-f", probeContainer]).catch(() => {});
      probeStarted = false;
    }
    if (networkCreated) {
      await spawnFn("docker", ["network", "rm", networkName]).catch(() => {});
      networkCreated = false;
    }
    if (tempEnvDir) {
      rmSync(tempEnvDir, { recursive: true, force: true });
      tempEnvDir = null;
    }
  };

  const onSignal = () => {
    void cleanup().finally(() => {
      process.exit(143);
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    const parsed = parseActionInputs(deps.env);
    const inputs = parsed.inputs;
    maxMinutesLimit = inputs.maxMinutes;
    prNumber = parsed.prNumber;
    shouldComment = inputs.comment;
    dryRun = inputs.dryRun;
    githubToken = inputs.githubToken;

    if (githubToken && !secretValues.includes(githubToken)) {
      secretValues.push(githubToken);
      maskSecret(githubToken);
    }
    for (const value of Object.values(inputs.headers)) {
      if (value) {
        secretValues.push(value);
        maskSecret(value);
      }
    }

    if (!inputs.presetFile) {
      const validPresets = listBuiltinPresets(deps.actionRoot);
      if (validPresets.length > 0 && !validPresets.includes(inputs.preset!)) {
        throw new Error(
          `Unknown preset "${inputs.preset}". Valid presets: ${validPresets.join(", ")}`
        );
      }
    }

    // SEC-01: Validate target URLs (and resolved A/AAAA records) BEFORE launching containers.
    // Static mode and probe sidecar containers are exempt.
    if (inputs.mode === "url") {
      await validateTargetUrlWithDns(inputs.baseUrl!, {
        allowPrivateTargets: inputs.allowPrivateTargets,
        lookupAll: deps.dnsLookupAll,
      });
      await validateTargetUrlWithDns(inputs.headUrl!, {
        allowPrivateTargets: inputs.allowPrivateTargets,
        lookupAll: deps.dnsLookupAll,
      });
    }

    // Pre-validate flow file target URLs too (URL mode only).
    if (inputs.flow && inputs.mode === "url") {
      const workspaceDir = emptyToUndefined(deps.env.GITHUB_WORKSPACE) ?? deps.cwd;
      const flowAbs = resolveFlowPath(inputs.flow, workspaceDir);
      const rawFlow = readFileSync(flowAbs, "utf8");
      const rewrittenBase = JSON.parse(
        rewriteFlowForTarget(rawFlow, new URL(inputs.baseUrl!).origin)
      ) as { steps: Array<{ type?: string; url?: string }> };
      for (const step of rewrittenBase.steps) {
        if (step.type === "goto" && typeof step.url === "string") {
          await validateTargetUrlWithDns(step.url, {
            allowPrivateTargets: inputs.allowPrivateTargets,
            lookupAll: deps.dnsLookupAll,
          });
        }
      }
    }

    // FM-02: Sweep orphaned VitalTest-labelled containers/networks older than 6 h.
    await sweepStaleDockerResources();

    // Kernel module check (reported plainly, never improvised).
    if (inputs.shaping === "auto" || inputs.shaping === "netem") {
      const netemCheck = await spawnFn("modprobe", ["sch_netem"]).catch(() => ({
        status: 1,
        stdout: "",
        stderr: "modprobe unavailable",
      }));
      const ifbCheck = await spawnFn("modprobe", ["ifb", "numifbs=1"]).catch(() => ({
        status: 1,
        stdout: "",
        stderr: "modprobe unavailable",
      }));
      log(
        `Kernel module check: sch_netem exit=${netemCheck.status}, ifb exit=${ifbCheck.status}`
      );
      if (netemCheck.status !== 0 || ifbCheck.status !== 0) {
        if (inputs.shaping === "netem") {
          log(
            "WARNING: sch_netem/ifb not loaded via modprobe; netem will only work if already loaded in kernel."
          );
        } else {
          log(
            "INFO: sch_netem/ifb unavailable via modprobe; runner will use netem only if available, else fall back to cdp-emulation."
          );
        }
      }
    }

    // Resolve runner image: pinned (pull immutable digest from image-digest.json) vs local build.
    const digestPath = join(deps.actionRoot, "apps", "action", "image-digest.json");
    const hasDigestFile = existsSync(digestPath);
    const effectiveImageMode: "pinned" | "local" =
      inputs.imageMode ?? (hasDigestFile ? "pinned" : "local");
    let imageRef = RUNNER_IMAGE;

    if (effectiveImageMode === "pinned") {
      assertWithinBudget("pull");
      if (!hasDigestFile) {
        throw new Error(
          `image-mode=pinned requested, but ${digestPath} does not exist yet.`
        );
      }
      const pin = ImageDigestSchema.parse(
        JSON.parse(readFileSync(digestPath, "utf8"))
      );
      imageRef = `${pin.image}@${pin.digest}`;
      const tPull = nowFn();
      const pullRes = await spawnFn("docker", ["pull", imageRef]);
      phaseTimingsMs["pull"] = nowFn() - tPull;
      if (pullRes.status !== 0) {
        throw new Error(
          `docker pull ${imageRef} failed (exit ${pullRes.status}): ${pullRes.stderr || pullRes.stdout}`
        );
      }
      log(`Using pinned runner image: ${imageRef} (version ${pin.version})`);
    } else {
      assertWithinBudget("build");
      const tBuild = nowFn();
      const buildRes = await spawnFn("docker", [
        "build",
        "-f",
        join(deps.actionRoot, "docker", "runner.Dockerfile"),
        "-t",
        RUNNER_IMAGE,
        deps.actionRoot,
      ]);
      phaseTimingsMs["build"] = nowFn() - tBuild;
      if (buildRes.status !== 0) {
        throw new Error(
          `docker build failed (exit ${buildRes.status}): ${buildRes.stderr || buildRes.stdout}`
        );
      }
    }

    // Create isolated per-run Docker bridge network (NEVER --network host).
    assertWithinBudget("network");
    const tNet = nowFn();
    const netRes = await spawnFn("docker", [
      "network",
      "create",
      "--label",
      `${LABEL_KEY}=${runId}`,
      networkName,
    ]);
    phaseTimingsMs["network"] = nowFn() - tNet;
    if (netRes.status !== 0) {
      throw new Error(
        `docker network create failed (exit ${netRes.status}): ${netRes.stderr || netRes.stdout}`
      );
    }
    networkCreated = true;

    const waitReady = async (name: string, path: string, method: "GET" | "HEAD" = "GET") => {
      const timeoutMs = deps.readyTimeoutMs ?? STATIC_READY_TIMEOUT_MS;
      const pollMs = deps.readyPollMs ?? STATIC_READY_POLL_MS;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const check = await spawnFn("docker", [
          "exec",
          name,
          "node",
          "-e",
          `fetch("http://127.0.0.1:${STATIC_PORT}${path}",{method:"${method}"}).then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))`,
        ]);
        if (check.status === 0) return;
        await new Promise((r) => setTimeout(r, pollMs));
      }
      throw new Error(`Container ${name} (${path}) did not return HTTP 200 within ${timeoutMs}ms.`);
    };

    // Start independent 3 MB shaping probe sidecar on the same isolated network.
    const tReady = nowFn();
    const probeStartRes = await spawnFn("docker", [
      "run",
      "-d",
      "--rm",
      "--label",
      `${LABEL_KEY}=${runId}`,
      "--name",
      probeContainer,
      "--network",
      networkName,
      "--network-alias",
      "probe",
      "--entrypoint",
      "node",
      imageRef,
      "packages/runner/bin/static-server.mjs",
      "--dir",
      "/tmp",
      "--host",
      "0.0.0.0",
      "--port",
      String(STATIC_PORT),
    ]);
    if (probeStartRes.status !== 0) {
      throw new Error(
        `Failed to start shaping probe sidecar (exit ${probeStartRes.status}): ${probeStartRes.stderr || probeStartRes.stdout}`
      );
    }
    probeStarted = true;
    await waitReady(probeContainer, PROBE_PATH, "HEAD");
    const sidecarProbeUrl = `http://probe:${STATIC_PORT}${PROBE_PATH}`;

    let baseTarget: string;
    let headTarget: string;

    if (inputs.mode === "static") {
      const baseDirAbs = resolve(deps.cwd, inputs.baseDir!);
      const headDirAbs = resolve(deps.cwd, inputs.headDir!);
      if (!existsSync(baseDirAbs)) {
        throw new Error(`base-dir does not exist: ${inputs.baseDir}`);
      }
      if (!existsSync(headDirAbs)) {
        throw new Error(`head-dir does not exist: ${inputs.headDir}`);
      }

      const startStatic = async (
        name: string,
        alias: string,
        dirAbs: string
      ) => {
        const res = await spawnFn("docker", [
          "run",
          "-d",
          "--rm",
          "--label",
          `${LABEL_KEY}=${runId}`,
          "--name",
          name,
          "--network",
          networkName,
          "--network-alias",
          alias,
          "--entrypoint",
          "node",
          "-v",
          `${dirAbs}:/site:ro`,
          imageRef,
          "packages/runner/bin/static-server.mjs",
          "--dir",
          "/site",
          "--host",
          "0.0.0.0",
          "--port",
          String(STATIC_PORT),
        ]);
        if (res.status !== 0) {
          throw new Error(
            `Failed to start static server container ${alias} (exit ${res.status}): ${res.stderr || res.stdout}`
          );
        }
      };

      await startStatic(baseContainer, "base", baseDirAbs);
      baseStarted = true;
      await startStatic(headContainer, "head", headDirAbs);
      headStarted = true;

      await waitReady(baseContainer, "/");
      await waitReady(headContainer, "/");

      baseTarget = `http://base:${STATIC_PORT}/`;
      headTarget = `http://head:${STATIC_PORT}/`;
    } else {
      baseTarget = inputs.baseUrl!;
      headTarget = inputs.headUrl!;
    }
    phaseTimingsMs["readiness"] = nowFn() - tReady;

    const limits = readPresetLimits(
      inputs.preset,
      inputs.presetFile,
      deps.cwd,
      deps.actionRoot
    );

    const dockerArgs: string[] = [
      "run",
      "--rm",
      "--label",
      `${LABEL_KEY}=${runId}`,
      "--name",
      runnerContainer,
      "--init",
      "--ipc=host",
      "--network",
      networkName,
      "--cap-drop",
      "ALL",
      "--cap-add",
      "NET_ADMIN",
      "--security-opt",
      "no-new-privileges",
      "--memory",
      `${limits.memoryMb}m`,
      "--cpus",
      String(limits.cpus),
      "-v",
      `${outDir}:/app/out`,
      "-e",
      `VITALTEST_PROBE_URL=${sidecarProbeUrl}`,
    ];
    if (inputs.allowPrivateTargets || inputs.mode === "static") {
      dockerArgs.push("-e", "VITALTEST_ALLOW_PRIVATE_TARGETS=true");
    }
    if (inputs.showTitles) {
      dockerArgs.push("-e", "VITALTEST_SHOW_TITLES=true");
    }

    if (inputs.mode === "static") {
      const shortSha = (ref: string | undefined) =>
        ref && /^[0-9a-f]{7,40}$/i.test(ref.trim()) ? ref.trim().slice(0, 7) : ref?.trim();
      const baseShort = shortSha(inputs.baseRef);
      const headShort = shortSha(inputs.headRef);
      dockerArgs.push(
        "-e",
        `VITALTEST_BASE_LABEL=${baseShort ? `static build of ${baseShort}` : "static build (base)"}`,
        "-e",
        `VITALTEST_HEAD_LABEL=${headShort ? `static build of ${headShort}` : "static build (head)"}`
      );
    }
    if (deps.env.GITHUB_SERVER_URL && deps.env.GITHUB_REPOSITORY) {
      dockerArgs.push(
        "-e",
        `VITALTEST_REPO_URL=${deps.env.GITHUB_SERVER_URL}/${deps.env.GITHUB_REPOSITORY}`
      );
    }

    if (Object.keys(inputs.headers).length > 0) {
      tempEnvDir = mkdtempSync(join(tmpdir(), "vitaltest-env-"));
      chmodSync(tempEnvDir, 0o700);
      const envFile = writeEnvFile(tempEnvDir, inputs.headers, inputs.headerOrigins);
      dockerArgs.push("--env-file", envFile);
    }

    let containerPresetArgs: string[];
    if (inputs.presetFile) {
      const presetAbs = existsSync(resolve(deps.cwd, inputs.presetFile))
        ? resolve(deps.cwd, inputs.presetFile)
        : resolve(deps.actionRoot, inputs.presetFile);
      if (!existsSync(presetAbs)) {
        throw new Error(`preset-file does not exist: ${inputs.presetFile}`);
      }
      const presetFileName = basename(presetAbs);
      dockerArgs.push("-v", `${presetAbs}:/tmp/vitaltest-preset/${presetFileName}:ro`);
      containerPresetArgs = [
        "--preset-file",
        `/tmp/vitaltest-preset/${presetFileName}`,
      ];
    } else {
      containerPresetArgs = ["--preset", inputs.preset!];
    }

    if (inputs.flow) {
      const workspaceDir = emptyToUndefined(deps.env.GITHUB_WORKSPACE) ?? deps.cwd;
      const flowAbs = resolveFlowPath(inputs.flow, workspaceDir);
      const rawFlow = readFileSync(flowAbs, "utf8");
      if (!tempEnvDir) {
        tempEnvDir = mkdtempSync(join(tmpdir(), "vitaltest-env-"));
        chmodSync(tempEnvDir, 0o700);
      }
      const baseOrigin = new URL(baseTarget).origin;
      const headOrigin = new URL(headTarget).origin;
      const baseFlowPath = join(tempEnvDir, "base-flow.json");
      const headFlowPath = join(tempEnvDir, "head-flow.json");
      writeFileSync(baseFlowPath, rewriteFlowForTarget(rawFlow, baseOrigin), "utf8");
      writeFileSync(headFlowPath, rewriteFlowForTarget(rawFlow, headOrigin), "utf8");
      dockerArgs.push(
        "-v",
        `${baseFlowPath}:/tmp/vitaltest-base-flow.json:ro`,
        "-v",
        `${headFlowPath}:/tmp/vitaltest-head-flow.json:ro`
      );
      baseTarget = "/tmp/vitaltest-base-flow.json";
      headTarget = "/tmp/vitaltest-head-flow.json";
    }

    dockerArgs.push(
      imageRef,
      "compare",
      "--base",
      baseTarget,
      "--head",
      headTarget,
      ...containerPresetArgs,
      "--pairs",
      String(inputs.pairs),
      "--max-parallel",
      "1",
      "--shaping",
      inputs.shaping,
      "--out",
      "/app/out"
    );
    if (inputs.baseRef) dockerArgs.push("--base-ref", inputs.baseRef);
    if (inputs.headRef) dockerArgs.push("--head-ref", inputs.headRef);
    if (inputs.runUrl) dockerArgs.push("--run-url", inputs.runUrl);
    if (!inputs.blockDefaults) dockerArgs.push("--no-block-defaults");
    for (const pattern of inputs.blockRequests) {
      dockerArgs.push("--block-pattern", pattern);
    }

    const remainingForRunnerMs = assertWithinBudget("runner");
    const tRunner = nowFn();
    runnerStarted = true;
    const runRes = await spawnFn("docker", dockerArgs, {
      timeoutMs: remainingForRunnerMs,
    });
    phaseTimingsMs["runner"] = nowFn() - tRunner;
    if (runRes.stdout) log(runRes.stdout.trimEnd());
    if (runRes.stderr) log(runRes.stderr.trimEnd());

    if (runRes.timedOut || nowFn() - startWallMs >= maxMinutesLimit * 60_000) {
      throw new Error(
        `VitalTest could not finish within ${maxMinutesLimit} minutes.`
      );
    }

    const compareJsonPath = join(outDir, "compare.json");
    if (!existsSync(compareJsonPath)) {
      throw new Error(
        `Runner exited ${runRes.status} without producing compare.json.`
      );
    }

    const tRender = nowFn();
    const compare = JSON.parse(readFileSync(compareJsonPath, "utf8")) as CompareResultInput;
    if (compare.phaseTimings) {
      if (compare.phaseTimings.shapingMs !== undefined) {
        phaseTimingsMs["runner:shaping"] = compare.phaseTimings.shapingMs;
      }
      if (compare.phaseTimings.probeMs !== undefined) {
        phaseTimingsMs["runner:probe"] = compare.phaseTimings.probeMs;
      }
      if (compare.phaseTimings.warmupMs !== undefined) {
        phaseTimingsMs["runner:warmup"] = compare.phaseTimings.warmupMs;
      }
      if (compare.phaseTimings.passesMs !== undefined) {
        phaseTimingsMs["runner:passes"] = compare.phaseTimings.passesMs;
      }
      if (compare.phaseTimings.confirmMs !== undefined) {
        phaseTimingsMs["runner:confirm"] = compare.phaseTimings.confirmMs;
      }
    }
    const markdown = renderComment(compare, { showUrls: inputs.showUrls });
    writeFileSync(join(outDir, "comment.md"), markdown, "utf8");
    phaseTimingsMs["render"] = nowFn() - tRender;
    phaseTimingsMs["total"] = nowFn() - startWallMs;

    const { commentUrl, commentStatus } = await publishReport(markdown);
    if (inputs.showTitles && compare.targetHealth) {
      const bTitle = compare.targetHealth.base?.title;
      const hTitle = compare.targetHealth.head?.title;
      if (bTitle || hTitle) {
        writeSummary(
          [
            "",
            "**Document titles (step summary only, truncated to 80 chars):**",
            bTitle ? `- Base: ${escapePageText(bTitle, 80)}` : "",
            hTitle ? `- Head: ${escapePageText(hTitle, 80)}` : "",
            "",
          ]
            .filter((l) => l !== "")
            .join("\n")
        );
      }
    }
    writeSummary(formatPhaseTimingsSummary(phaseTimingsMs));
    setOutput("verdict", compare.overallVerdict);
    setOutput("comment-status", commentStatus);
    if (commentUrl) setOutput("comment-url", commentUrl);

    return {
      exitCode: 0,
      verdict: compare.overallVerdict,
      commentUrl,
      outDir,
      markdown,
    };
  } catch (error) {
    const rawMsg = formatErrorReason(error);
    const neutralMd = formatNeutralErrorComment(rawMsg, secretValues);
    const safeError = redactActionText(rawMsg, secretValues);
    phaseTimingsMs["total"] = nowFn() - startWallMs;
    writeFileSync(join(outDir, "comment.md"), neutralMd, "utf8");
    const { commentUrl, commentStatus } = await publishReport(neutralMd);
    writeSummary(formatPhaseTimingsSummary(phaseTimingsMs));
    setOutput("verdict", "ERROR");
    setOutput("comment-status", commentStatus);
    if (commentUrl) setOutput("comment-url", commentUrl);
    // Advisory only: exit 0 on any error after posting/writing the neutral report.
    return {
      exitCode: 0,
      verdict: "ERROR",
      commentUrl,
      outDir,
      markdown: neutralMd,
      error: safeError,
    };
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await cleanup();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const actionPath = process.env.VITALTEST_ACTION_PATH ?? resolve(import.meta.dirname, "..");
  const actionRoot = resolve(actionPath, "../..");
  runActionOrchestrator({
    env: process.env,
    cwd: process.cwd(),
    actionRoot,
  })
    .then((res) => {
      process.exitCode = res.exitCode;
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`Error: ${redactActionText(msg, [process.env.GITHUB_TOKEN ?? ""])}`);
      process.exitCode = 0;
    });
}
