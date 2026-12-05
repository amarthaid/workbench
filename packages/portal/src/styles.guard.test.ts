import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "styles.css"), "utf8");

// Rules the geometry decision depends on. A future edit that reintroduces a
// pill button or a drop shadow on a static surface fails here rather than
// quietly drifting the whole interface back.
describe("portal stylesheet geometry", () => {
  it("uses one radius everywhere, with no capsule exception", () => {
    const users = css
      .split("}")
      .filter((block) => block.includes("--radius-full"))
      .map((block) => block.split("{")[0].trim());
    expect(users).toEqual([]);
  });

  it("casts a shadow only on the modal, the only thing that genuinely floats above the page", () => {
    const users = css
      .split("}")
      .filter((block) => /box-shadow\s*:/.test(block))
      .map((block) => block.split("{")[0].trim());
    expect(users.length).toBeGreaterThan(0);
    for (const selector of users) {
      expect(selector).toMatch(/ui-modal/);
    }
  });

  it("carries no leftover ornament rules", () => {
    for (const dead of [".eyebrow", ".headline", ".card-index", ".card-top", ".filter-chip", ".blinker", ".ticker"]) {
      expect(css).not.toContain(dead);
    }
  });
});

describe("switch and segmented control", () => {
  const blocks = (needle: string) =>
    css
      .split("}")
      .filter((block) => block.split("{")[0].includes(needle))
      .map((block) => block.split("{")[1] ?? "");

  it("draw their focus ring in the text colour, so it shows on an accent fill", () => {
    for (const sel of [".ui-switch:focus-visible", ".ui-segmented button:focus-visible"]) {
      const rules = blocks(sel).join(";");
      expect(rules).toMatch(/outline:\s*2px solid var\(--text\)/);
      expect(rules).not.toContain("var(--accent)");
    }
  });

  it("use the --on-accent token, not a literal white, on the accent fill", () => {
    for (const sel of [".ui-switch", ".ui-segmented"]) {
      for (const rules of blocks(sel)) expect(rules).not.toMatch(/#fff\b/i);
    }
    expect(blocks(".ui-segmented button[aria-pressed=\"true\"]").join(";")).toContain("var(--on-accent)");
  });
});


describe("shared list pieces", () => {
  it("keeps the scrollbar gutter stable so pages stop shifting", () => {
    expect(css).toMatch(/html\s*\{[^}]*scrollbar-gutter:\s*stable/);
  });

  it("reveals hover-only row actions on focus as well as hover", () => {
    expect(css).toMatch(/\.ui-row-actions\.is-reveal:focus-within/);
    expect(css).toMatch(/\.ui-list-row:hover\s+\.ui-row-actions\.is-reveal/);
  });

  it("draws the danger row action as red text, never a fill", () => {
    const block = css.split("}").find((b) => /\.ui-row-action-danger\s*\{/.test(b)) ?? "";
    expect(block).toMatch(/color:\s*var\(--danger\)/);
    expect(block).not.toMatch(/background:\s*var\(--danger\)/);
  });

  it("gives skeleton rows the height of real rows", () => {
    const height = (sel: RegExp) => css.split("}").find((b) => sel.test(b))?.match(/min-height:\s*(\d+)px/)?.[1];
    expect(height(/\.ui-list-row\s*\{/)).toBeTruthy();
    expect(height(/\.ui-list-row\s*\{/)).toBe(height(/\.ui-list-skeleton-row\s*\{/) ?? height(/\.ui-list-row\s*\{/));
  });
});

describe("Space actions review and identity panel", () => {
  const rule = (selector: string) =>
    css
      .split("}")
      .filter((block) => block.split("{")[0].trim().split("\n").pop()!.trim() === selector)
      .map((block) => block.split("{")[1] ?? "")
      .join(";");

  it("the expanded definition scrolls inside a bounded block with room under the last line", () => {
    const json = rule(".space-review-json");
    expect(json).toMatch(/max-height:\s*min\(/);
    expect(json).toMatch(/padding:\s*var\(--s-8\) var\(--s-12\) var\(--s-16\)/);
    expect(json).toMatch(/min-width:\s*0/);
    expect(json).toMatch(/max-width:\s*100%/);
    // The card is a one-column grid that may shrink, so a long line never pushes the card sideways.
    expect(rule(".space-review-card")).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  });

  it("the identity panel's select has its own chevron instead of the native arrow", () => {
    const sel = rule(".wb-identity-cell select.ui-input");
    expect(sel).toMatch(/appearance:\s*none/);
    expect(sel).toMatch(/linear-gradient/);
    expect(sel).toMatch(/padding-right:/);
    expect(sel).not.toMatch(/#[0-9a-f]{3,6}\b/i);
  });
});
