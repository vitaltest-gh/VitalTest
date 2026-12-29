import { describe, expect, it } from "vitest";
import { escapePageText, MAX_PAGE_TEXT_LENGTH } from "./escape.js";
import { REPORT_MARKER } from "./render.js";

describe("escapePageText (output injection hardening)", () => {
  it("neutralizes markdown, backticks, pipes, mentions, images, HTML, hidden marker, and control chars", () => {
    const hostile =
      `Title | *bold* _em_ \`code\` [link](https://evil.test) ![img](https://evil.test/x.png) ` +
      `<script>alert(1)</script> @everyone @alice ${REPORT_MARKER}\n\r\x00\x07\x7f# heading > quote`;
    const escaped = escapePageText(hostile);

    expect(escaped).not.toContain(REPORT_MARKER);
    expect(escaped).not.toContain("<script>");
    expect(escaped).not.toContain("![img](");
    expect(escaped).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(escaped).not.toContain("\n");
    expect(escaped).not.toContain("\r");
    // Unescaped pipe must not break markdown tables.
    expect(escaped).not.toMatch(/(?<!\\)\|/);
    // @mentions must not remain pingable bare "@everyone" / "@alice".
    expect(escaped).not.toMatch(/(?:^|\s)@everyone\b/);
    expect(escaped).not.toMatch(/(?:^|\s)@alice\b/);
    // Backticks must be neutralized so they cannot close surrounding code spans.
    expect(escaped).not.toContain("`");
  });

  it("caps length with an ellipsis", () => {
    const long = "a".repeat(MAX_PAGE_TEXT_LENGTH + 50);
    const out = escapePageText(long);
    expect(out.length).toBeLessThanOrEqual(MAX_PAGE_TEXT_LENGTH);
    expect(out.endsWith("…")).toBe(true);

    const shortCap = escapePageText("abcdefghij", 6);
    expect(shortCap.length).toBeLessThanOrEqual(6);
    expect(shortCap.endsWith("…")).toBe(true);
  });
});
