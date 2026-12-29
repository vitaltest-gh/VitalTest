import { REPORT_MARKER } from "./render.js";

export interface IssueCommentSummary {
  id: number;
  body?: string | null;
  user?: {
    login?: string | null;
  } | null;
}

/** Minimal Octokit surface required for idempotent comment upsert (easily mocked in tests). */
export interface OctokitLike {
  rest: {
    users?: {
      getAuthenticated?: () => Promise<{ data: { login: string } }>;
    };
    issues: {
      listComments: (params: {
        owner: string;
        repo: string;
        issue_number: number;
        per_page?: number;
        page?: number;
      }) => Promise<{ data: IssueCommentSummary[] }>;
      createComment: (params: {
        owner: string;
        repo: string;
        issue_number: number;
        body: string;
      }) => Promise<{ data: { id: number; html_url?: string } }>;
      updateComment: (params: {
        owner: string;
        repo: string;
        comment_id: number;
        body: string;
      }) => Promise<{ data: { id: number; html_url?: string } }>;
    };
  };
}

export interface UpsertCommentParams {
  octokit: OctokitLike;
  owner: string;
  repo: string;
  issueNumber: number;
  body: string;
  dryRun?: boolean;
  /** Optional expected bot login when users.getAuthenticated() is unavailable (e.g. GITHUB_TOKEN). */
  botLogin?: string;
  /** Known secret strings (e.g. GITHUB_TOKEN) redacted from all logs, errors, and comment output. */
  secrets?: readonly string[];
  logger?: (line: string) => void;
  /** Optional sleep override for testing 429 Retry-After backoff without real waits. */
  sleepFn?: (ms: number) => Promise<void>;
}

export interface UpsertCommentResult {
  action: "created" | "updated" | "dry-run" | "fallback-summary";
  commentId: number | null;
  commentUrl: string | null;
  body: string;
  reason?: string;
}

/**
 * Redacts known secret values and Authorization-style bearer/token headers.
 */
export function redactSecrets(
  text: string,
  secrets: readonly string[] = []
): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  out = out.replaceAll(/\b(Bearer|token)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, "$1 [REDACTED]");
  out = out.replaceAll(
    /(authorization["']?\s*[:=]\s*["']?)[^\r\n"',}]+/gi,
    "$1[REDACTED]"
  );
  return out;
}

const MAX_RATE_LIMIT_RETRY_MS = 60_000;

function getHttpStatus(error: unknown): number | null {
  if (typeof error === "object" && error !== null && "status" in error) {
    const s = (error as { status?: unknown }).status;
    return typeof s === "number" ? s : null;
  }
  return null;
}

function getRetryAfterMs(error: unknown): number {
  if (typeof error === "object" && error !== null && "response" in error) {
    const resp = (error as { response?: { headers?: Record<string, unknown> } }).response;
    const raw = resp?.headers?.["retry-after"] ?? resp?.headers?.["Retry-After"];
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      return Math.min(MAX_RATE_LIMIT_RETRY_MS, Math.round(raw * 1000));
    }
    if (typeof raw === "string") {
      const secs = Number(raw.trim());
      if (Number.isFinite(secs) && secs > 0) {
        return Math.min(MAX_RATE_LIMIT_RETRY_MS, Math.round(secs * 1000));
      }
      const dateMs = Date.parse(raw);
      if (Number.isFinite(dateMs)) {
        return Math.min(MAX_RATE_LIMIT_RETRY_MS, Math.max(0, dateMs - Date.now()));
      }
    }
  }
  return 5_000;
}

function isRateLimitError(error: unknown): boolean {
  const status = getHttpStatus(error);
  if (status === 429) return true;
  if (status === 403 && error instanceof Error) {
    return /secondary rate limit|rate limit/i.test(error.message);
  }
  return false;
}

async function resolveOwnLogin(
  octokit: OctokitLike,
  fallbackBotLogin: string
): Promise<string> {
  if (octokit.rest.users?.getAuthenticated) {
    try {
      const { data } = await octokit.rest.users.getAuthenticated();
      if (data?.login) return data.login;
    } catch (err) {
      // GitHub Actions installation tokens (GITHUB_TOKEN) often return 403 on getAuthenticated().
      if (getHttpStatus(err) !== 403) {
        throw err;
      }
    }
  }
  return fallbackBotLogin;
}

export async function upsertComment(
  params: UpsertCommentParams
): Promise<UpsertCommentResult> {
  const secrets = params.secrets ?? [];
  const log = (msg: string) => {
    const safe = redactSecrets(msg, secrets);
    if (params.logger) {
      params.logger(safe);
    } else {
      console.log(safe);
    }
  };
  const safeBody = redactSecrets(params.body, secrets);

  if (params.dryRun) {
    log(
      `[dry-run] Would upsert VitalTest comment on ${params.owner}/${params.repo}#${params.issueNumber} (${safeBody.length} chars; no API calls made).`
    );
    log(safeBody);
    return {
      action: "dry-run",
      commentId: null,
      commentUrl: null,
      body: safeBody,
    };
  }

  const sleepFn =
    params.sleepFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let retriedRateLimit = false;
  while (true) {
    try {
      const ownLogin = (
        await resolveOwnLogin(
          params.octokit,
          params.botLogin ?? "github-actions[bot]"
        )
      ).toLowerCase();

      // Paginate through all PR comments; only edit a comment authored by our own identity.
      let existingId: number | null = null;
      const perPage = 100;
      for (let page = 1; ; page += 1) {
        const { data } = await params.octokit.rest.issues.listComments({
          owner: params.owner,
          repo: params.repo,
          issue_number: params.issueNumber,
          per_page: perPage,
          page,
        });

        for (const comment of data) {
          const hasMarker =
            typeof comment.body === "string" &&
            comment.body.includes(REPORT_MARKER);
          const authorLogin = (comment.user?.login ?? "").toLowerCase();
          if (hasMarker && authorLogin === ownLogin) {
            existingId = comment.id;
            break;
          }
        }
        if (existingId !== null || data.length < perPage) {
          break;
        }
      }

      if (existingId !== null) {
        const { data } = await params.octokit.rest.issues.updateComment({
          owner: params.owner,
          repo: params.repo,
          comment_id: existingId,
          body: safeBody,
        });
        log(
          `Updated existing VitalTest comment ${data.id} on ${params.owner}/${params.repo}#${params.issueNumber}.`
        );
        return {
          action: "updated",
          commentId: data.id,
          commentUrl: data.html_url ?? null,
          body: safeBody,
        };
      }

      const { data } = await params.octokit.rest.issues.createComment({
        owner: params.owner,
        repo: params.repo,
        issue_number: params.issueNumber,
        body: safeBody,
      });
      log(
        `Created VitalTest comment ${data.id} on ${params.owner}/${params.repo}#${params.issueNumber}.`
      );
      return {
        action: "created",
        commentId: data.id,
        commentUrl: data.html_url ?? null,
        body: safeBody,
      };
    } catch (error) {
      const status = getHttpStatus(error);
      const rawMsg = error instanceof Error ? error.message : String(error);
      const safeMsg = redactSecrets(rawMsg, secrets);
      if (isRateLimitError(error) && !retriedRateLimit) {
        retriedRateLimit = true;
        const waitMs = getRetryAfterMs(error);
        log(
          `GitHub API rate limit (HTTP ${status ?? "unknown"}); retrying once after ${Math.round(waitMs / 1000)}s.`
        );
        await sleepFn(waitMs);
        continue;
      }
      if (status === 403 || status === 404 || status === 422 || status === 429 || isRateLimitError(error)) {
        const reason = `GitHub API returned ${status ?? "rate-limit"}. Falling back to job summary: ${safeMsg}`;
        log(reason);
        return {
          action: "fallback-summary",
          commentId: null,
          commentUrl: null,
          body: safeBody,
          reason,
        };
      }
      throw new Error(safeMsg);
    }
  }
}
