/**
 * Preview-platform request blocking (Step 2.3b).
 *
 * ONLY patterns verified from the vendor's own documentation or from a captured
 * VitalTest HAR/issue belong in `DEFAULT_BLOCK_PATTERNS`.
 */
export interface DefaultBlockPatternEntry {
  pattern: string;
  vendor: string;
  source: string;
}

export const DEFAULT_BLOCK_PATTERN_ENTRIES: readonly DefaultBlockPatternEntry[] = [
  {
    // Verified from VitalTest Issue #3 (smoke-test-vt run 52274717324):
    // Netlify Edge appended `<script async src="/.netlify/scripts/hud?variant=public">`
    // to base only, which creates an inline srcdoc iframe (11,164 bytes).
    pattern: "**/.netlify/scripts/hud*",
    vendor: "Netlify",
    source: "VitalTest Issue #3 (https://github.com/vitaltest-gh/VitalTest/issues/3)",
  },
  {
    // Verified from Vercel Toolbar CSP documentation:
    // https://vercel.com/docs/vercel-toolbar/managing-toolbar#content-security-policy
    // script URL pattern: https://vercel.live/_next-live/feedback/feedback.js
    pattern: "https://vercel.live/_next-live/feedback/*",
    vendor: "Vercel",
    source: "https://vercel.com/docs/vercel-toolbar/managing-toolbar#content-security-policy",
  },
];

export const DEFAULT_BLOCK_PATTERNS: readonly string[] =
  DEFAULT_BLOCK_PATTERN_ENTRIES.map((e) => e.pattern);

/**
 * Converts a URL glob pattern (supporting `*` and `**`) to a RegExp.
 * Escapes all other regex metacharacters.
 */
export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const withWildcards = escaped.replace(/\*\*/g, ".*").replace(/\*/g, ".*");
  return new RegExp(`^${withWildcards}$`, "i");
}

export function parseMultilineBlockPatterns(
  raw: string | undefined
): string[] {
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

export function resolveBlockPatterns(params: {
  blockDefaults?: boolean;
  customPatterns?: readonly string[];
}): string[] {
  const out: string[] = [];
  if (params.blockDefaults !== false) {
    out.push(...DEFAULT_BLOCK_PATTERNS);
  }
  if (params.customPatterns) {
    for (const p of params.customPatterns) {
      const trimmed = p.trim();
      if (trimmed.length > 0 && !out.includes(trimmed)) {
        out.push(trimmed);
      }
    }
  }
  return out;
}

export interface CompiledBlockMatcher {
  patterns: string[];
  match: (url: string) => string | null;
}

export function createBlockMatcher(
  patterns: readonly string[]
): CompiledBlockMatcher {
  const compiled = patterns.map((pattern) => ({
    pattern,
    regex: globToRegExp(pattern),
  }));
  return {
    patterns: [...patterns],
    match(url: string): string | null {
      for (const entry of compiled) {
        if (entry.regex.test(url)) {
          return entry.pattern;
        }
      }
      return null;
    },
  };
}
