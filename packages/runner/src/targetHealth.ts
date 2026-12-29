/**
 * Target health guard (Step 2.3b).
 *
 * Prevents posting a misleading "No significant change" verdict when either
 * target served an error page, redirected to a different site (e.g. SSO/login),
 * or returned an empty/stub document.
 */

export const MIN_DOCUMENT_BYTES = 200;

export const AUTH_WALL_TITLE_RE =
  /login|sign in|authenticate|access denied|unauthorized|protection/i;

/**
 * Common two-label public suffixes so `getRegistrableSite("www.foo.co.in")`
 * yields `"foo.co.in"` instead of `"co.in"`.
 */
const MULTI_PART_SUFFIXES = new Set([
  "co.in",
  "org.in",
  "net.in",
  "gov.in",
  "ac.in",
  "co.uk",
  "org.uk",
  "gov.uk",
  "ac.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.jp",
  "co.nz",
  "com.br",
  "com.sg",
  "co.za",
]);

export interface SideTargetHealth {
  requestedUrl: string;
  requestedOrigin: string;
  finalUrl: string;
  finalOrigin: string;
  status: number | null;
  title: string;
  documentBytes: number | null;
}

export interface TargetHealthEvaluation {
  unmeasurable: boolean;
  reasons: string[];
  warnings: string[];
  base: SideTargetHealth | null;
  head: SideTargetHealth | null;
}

export function getRegistrableSite(hostname: string): string {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!host) return "";
  // IP addresses and single-label hosts (localhost, Docker service names base/head)
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":") || !host.includes(".")) {
    return host;
  }
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  const lastTwo = parts.slice(-2).join(".");
  if (MULTI_PART_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return lastTwo;
}

function originToSite(origin: string): string {
  try {
    return getRegistrableSite(new URL(origin).hostname);
  } catch {
    return origin.toLowerCase();
  }
}

function originToHostname(origin: string): string {
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return origin.toLowerCase();
  }
}

function isHarmlessSameSiteRedirect(fromOrigin: string, toOrigin: string): boolean {
  if (fromOrigin === toOrigin) return true;
  const fromSite = originToSite(fromOrigin);
  const toSite = originToSite(toOrigin);
  if (!fromSite || fromSite !== toSite) return false;
  const fromHost = originToHostname(fromOrigin);
  const toHost = originToHostname(toOrigin);
  // Same hostname (e.g. http -> https) or apex <-> www on the same site.
  return (
    fromHost === toHost ||
    fromHost === `www.${toHost}` ||
    toHost === `www.${fromHost}`
  );
}

function evaluateSingleSide(
  side: "base" | "head",
  health: SideTargetHealth,
  reasons: string[],
  warnings: string[]
): void {
  if (health.status === null || health.status < 200 || health.status >= 300) {
    reasons.push(
      `${side} returned HTTP ${health.status ?? "unknown"} after redirects (expected 2xx) at ${health.finalUrl}.`
    );
  }

  if (health.finalOrigin !== health.requestedOrigin) {
    const reqSite = originToSite(health.requestedOrigin);
    const finSite = originToSite(health.finalOrigin);
    if (reqSite !== finSite) {
      reasons.push(
        `${side} redirected from ${health.requestedOrigin} to a different site (${health.finalOrigin}).`
      );
    }
  }

  if (health.documentBytes === null || health.documentBytes < MIN_DOCUMENT_BYTES) {
    reasons.push(
      `${side} document is empty or too small (${health.documentBytes ?? "unknown"} bytes < ${MIN_DOCUMENT_BYTES} bytes minimum) at ${health.finalUrl}.`
    );
  }

  if (AUTH_WALL_TITLE_RE.test(health.title)) {
    warnings.push(
      `${side} page title looks like an auth/access wall (HTTP ${health.status ?? "unknown"}, final URL: ${health.finalUrl}).`
    );
  }
}

export function evaluateTargetHealth(params: {
  base: SideTargetHealth | null;
  head: SideTargetHealth | null;
}): TargetHealthEvaluation {
  const reasons: string[] = [];
  const warnings: string[] = [];

  if (params.base) {
    evaluateSingleSide("base", params.base, reasons, warnings);
  }
  if (params.head) {
    evaluateSingleSide("head", params.head, reasons, warnings);
  }

  if (params.base && params.head) {
    const baseChangedOrigin = params.base.finalOrigin !== params.base.requestedOrigin;
    const headChangedOrigin = params.head.finalOrigin !== params.head.requestedOrigin;
    const baseHarmless = isHarmlessSameSiteRedirect(
      params.base.requestedOrigin,
      params.base.finalOrigin
    );
    const headHarmless = isHarmlessSameSiteRedirect(
      params.head.requestedOrigin,
      params.head.finalOrigin
    );

    if (
      (baseChangedOrigin && !baseHarmless) !==
      (headChangedOrigin && !headHarmless)
    ) {
      reasons.push(
        `base and head redirected differently (base: ${params.base.requestedOrigin} -> ${params.base.finalOrigin}; head: ${params.head.requestedOrigin} -> ${params.head.finalOrigin}).`
      );
    } else if (
      baseChangedOrigin &&
      headChangedOrigin &&
      !baseHarmless &&
      !headHarmless &&
      params.base.finalOrigin !== params.head.finalOrigin
    ) {
      reasons.push(
        `base and head redirected to different origins (base -> ${params.base.finalOrigin}; head -> ${params.head.finalOrigin}).`
      );
    } else if (
      baseChangedOrigin &&
      headChangedOrigin &&
      originToHostname(params.base.finalOrigin) !== originToHostname(params.head.finalOrigin) &&
      originToSite(params.base.finalOrigin) === originToSite(params.head.finalOrigin)
    ) {
      // Same site, but redirected to different subdomains (e.g. a -> login.a vs a -> app.a)
      reasons.push(
        `base and head redirected to different hosts on the same site (base -> ${params.base.finalOrigin}; head -> ${params.head.finalOrigin}).`
      );
    }

    const baseTitle = params.base.title.trim();
    const headTitle = params.head.title.trim();
    if (baseTitle !== headTitle) {
      warnings.push("Document titles differ between base and head.");
    }
  }

  return {
    unmeasurable: reasons.length > 0,
    reasons,
    warnings,
    base: params.base,
    head: params.head,
  };
}

/**
 * Evaluates target health across EVERY counted pass of both sides (COR-02).
 * If any pass returns non-2xx, changes final origin, or drops below MIN_DOCUMENT_BYTES,
 * returns `unmeasurable: true` with `"target health changed between passes"` when
 * passes on the same side disagree. Title changes between passes emit a warning only.
 */
export function evaluateTargetHealthAcrossPasses(params: {
  basePasses: readonly SideTargetHealth[];
  headPasses: readonly SideTargetHealth[];
}): TargetHealthEvaluation {
  const firstBase = params.basePasses[0] ?? null;
  const firstHead = params.headPasses[0] ?? null;
  const baseEval = evaluateTargetHealth({ base: firstBase, head: firstHead });
  const reasons = [...baseEval.reasons];
  const warnings = [...baseEval.warnings];

  const checkSide = (side: "base" | "head", passes: readonly SideTargetHealth[]) => {
    if (passes.length === 0) return;
    const ref = passes[0]!;
    let titleChanged = false;
    for (let i = 1; i < passes.length; i += 1) {
      const p = passes[i]!;
      const changedOrigin = p.finalOrigin !== ref.finalOrigin;
      const changedStatus = p.status !== ref.status;
      const badStatus = p.status === null || p.status < 200 || p.status >= 300;
      const tinyDoc = p.documentBytes === null || p.documentBytes < MIN_DOCUMENT_BYTES;
      if (badStatus || changedOrigin || tinyDoc || (changedStatus && (p.status === null || p.status < 200 || p.status >= 300))) {
        const detail = badStatus
          ? `HTTP ${p.status ?? "unknown"}`
          : changedOrigin
            ? `origin changed ${ref.finalOrigin} -> ${p.finalOrigin}`
            : `document size ${p.documentBytes ?? "unknown"} bytes`;
        reasons.push(
          `${side} target health changed between passes (pass ${i + 1}: ${detail}).`
        );
      } else if (AUTH_WALL_TITLE_RE.test(p.title)) {
        warnings.push(
          `${side} pass ${i + 1} page title looks like an auth/access wall (HTTP ${p.status ?? "unknown"}, final URL: ${p.finalUrl}).`
        );
      }
      if (p.title.trim() !== ref.title.trim()) {
        titleChanged = true;
      }
    }
    if (titleChanged) {
      warnings.push(`${side} document title changed between passes.`);
    }
  };

  checkSide("base", params.basePasses);
  checkSide("head", params.headPasses);

  return {
    unmeasurable: reasons.length > 0,
    reasons: [...new Set(reasons)],
    warnings: [...new Set(warnings)],
    base: firstBase,
    head: firstHead,
  };
}
