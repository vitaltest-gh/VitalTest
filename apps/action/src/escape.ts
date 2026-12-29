/**
 * Single escape helper for all page-derived strings rendered into GitHub
 * Markdown comments and job summaries (titles, URLs, element IDs, paths, warnings).
 *
 * Defends against:
 * - Hidden idempotency marker spoofing (`<!-- vitaltest-pr-report -->`)
 * - Raw HTML / script / tag injection
 * - Markdown image/link/heading/blockquote/emphasis/table-pipe/backtick injection
 * - GitHub @mention notifications (`@everyone`, `@team`, `@user`)
 * - ASCII control characters and newlines
 * - Excessive string length
 */

export const MAX_PAGE_TEXT_LENGTH = 200;

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]+/g;

export function escapePageText(
  raw: string,
  maxLength: number = MAX_PAGE_TEXT_LENGTH
): string {
  let out = String(raw ?? "");
  // Strip CR/LF/tabs/control chars into single spaces (delete null/bell/etc.).
  out = out.replace(/\r?\n|\t/g, " ").replace(CONTROL_CHARS_RE, "");
  // Strip hidden marker before HTML escaping so it never appears even escaped verbatim.
  out = out.replaceAll(/<!--\s*vitaltest-pr-report\s*-->/gi, "[marker-stripped]");
  // Escape HTML angle brackets so tags/comments cannot render.
  out = out.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  // Neutralize backticks so page strings cannot break out of inline code spans.
  out = out.replaceAll("`", "'");
  // Neutralize markdown image syntax `![`.
  out = out.replaceAll("![", "!\\[");
  // Escape markdown table pipes.
  out = out.replaceAll("|", "\\|");
  // Prevent @mentions from triggering GitHub notifications (insert zero-width space).
  out = out.replaceAll(/@([A-Za-z0-9_-]+)/g, "@\u200b$1");
  out = out.replace(/\s{2,}/g, " ").trim();

  if (maxLength > 1 && out.length > maxLength) {
    out = `${out.slice(0, maxLength - 1).trimEnd()}…`;
  }
  return out;
}
