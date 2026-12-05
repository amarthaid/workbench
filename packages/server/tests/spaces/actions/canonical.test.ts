import { describe, expect, it } from "vitest";
import { canonicalJson, contractHash } from "../../../src/spaces/actions/canonical";

describe("canonicalJson", () => {
  it("sorts keys recursively and keeps array order", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, 1, 2], c: null } })).toBe('{"a":{"c":null,"d":[3,1,2]},"b":1}');
  });
  it("drops undefined members like JSON.stringify", () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
  });
  it("is stable under key order", () => {
    expect(canonicalJson({ x: { b: 1, a: 2 }, y: [{ q: 1, p: 2 }] })).toBe(canonicalJson({ y: [{ p: 2, q: 1 }], x: { a: 2, b: 1 } }));
  });
  it("keeps a __proto__ key as data", () => {
    const o = JSON.parse('{"__proto__":{"x":1},"a":2}');
    expect(canonicalJson(o)).toBe('{"__proto__":{"x":1},"a":2}');
  });
});

describe("contractHash", () => {
  const actions = { a: { steps: [{ tool: "t", args: { x: 1, y: 2 } }] } } as any;
  const reordered = { a: { steps: [{ args: { y: 2, x: 1 }, tool: "t" }] } } as any;
  it("is a sha256 hex string, stable under key order", () => {
    const h = contractHash(["t"], actions);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(contractHash(["t"], reordered)).toBe(h);
  });
  it("sorts and de-duplicates tools", () => {
    expect(contractHash(["b", "a", "a"], actions)).toBe(contractHash(["a", "b"], actions));
  });
  it("changes when the tools or actions change", () => {
    const h = contractHash(["t"], actions);
    expect(contractHash(["t", "u"], actions)).not.toBe(h);
    expect(contractHash(["t"], { a: { steps: [{ tool: "t", args: { x: 2, y: 2 } }] } } as any)).not.toBe(h);
  });
});
