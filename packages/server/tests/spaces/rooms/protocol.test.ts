import { describe, it, expect } from "vitest";
import {
  WHOLE_SPACE,
  RoomError,
  checkDisplayName,
  checkJson,
  checkNamespace,
  dedupeName,
  mergePresence,
  newConnId,
  peerId,
  roomKey,
} from "../../../src/spaces/rooms/protocol";

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof RoomError ? e.code : "NOT_ROOM_ERROR";
  }
  return undefined;
}

function nest(depth: number): unknown {
  let v: unknown = 1;
  for (let i = 0; i < depth; i++) v = { a: v };
  return v;
}

describe("checkNamespace", () => {
  it("accepts 1 to 256 characters and the whole-Space room", () => {
    expect(WHOLE_SPACE).toBe("*");
    expect(checkNamespace("*")).toBe("*");
    expect(checkNamespace("gdoc:1AbC")).toBe("gdoc:1AbC");
    expect(checkNamespace("x".repeat(256))).toHaveLength(256);
  });

  it("refuses empty, too long, non-strings and control characters", () => {
    for (const bad of ["", "x".repeat(257), 5, null, undefined, {}, "a\nb", "a\u0000b", "a\u007fb"]) {
      expect(codeOf(() => checkNamespace(bad))).toBe("INVALID_DATA");
    }
  });
});

describe("checkJson", () => {
  it("returns the serialized text of JSON values", () => {
    expect(checkJson({ a: [1, "x", null, true] }, 100)).toBe('{"a":[1,"x",null,true]}');
    expect(checkJson("hi", 100)).toBe('"hi"');
    expect(checkJson(null, 100)).toBe("null");
  });

  it("refuses what is not JSON: functions, undefined, non-finite numbers, class instances", () => {
    expect(codeOf(() => checkJson(undefined, 100))).toBe("INVALID_DATA");
    expect(codeOf(() => checkJson(() => 1, 100))).toBe("INVALID_DATA");
    expect(codeOf(() => checkJson({ a: undefined }, 100))).toBe("INVALID_DATA");
    expect(codeOf(() => checkJson([1, NaN], 100))).toBe("INVALID_DATA");
    expect(codeOf(() => checkJson(Infinity, 100))).toBe("INVALID_DATA");
    expect(codeOf(() => checkJson({ when: new Date(0) }, 100))).toBe("INVALID_DATA");
    expect(codeOf(() => checkJson(new Map(), 100))).toBe("INVALID_DATA");
    expect(codeOf(() => checkJson(10n as unknown, 100))).toBe("INVALID_DATA");
  });

  it("allows depth 8 and refuses depth 9", () => {
    expect(() => checkJson(nest(8), 1000)).not.toThrow();
    expect(codeOf(() => checkJson(nest(9), 1000))).toBe("INVALID_DATA");
    expect(codeOf(() => checkJson([[[[[[[[[1]]]]]]]]], 1000))).toBe("INVALID_DATA");
  });

  it("measures size in UTF-8 bytes of the JSON text", () => {
    const fits = { k: "x".repeat(1024 - 8) }; // {"k":"..."} is 8 bytes of framing
    expect(Buffer.byteLength(JSON.stringify(fits))).toBe(1024);
    expect(() => checkJson(fits, 1024)).not.toThrow();
    expect(codeOf(() => checkJson({ k: "x".repeat(1024 - 7) }, 1024))).toBe("TOO_LARGE");
    expect(codeOf(() => checkJson("\u00e9".repeat(600), 1024))).toBe("TOO_LARGE");
  });

  it("with plainObject, refuses arrays and primitives", () => {
    expect(() => checkJson({}, 10, { plainObject: true })).not.toThrow();
    for (const bad of [[], "x", 1, null]) expect(codeOf(() => checkJson(bad, 10, { plainObject: true }))).toBe("INVALID_DATA");
  });

  it("accepts objects parsed from JSON with a __proto__ key", () => {
    const v = JSON.parse('{"__proto__":{"x":1}}');
    expect(checkJson(v, 100)).toBe('{"__proto__":{"x":1}}');
  });
});

describe("mergePresence", () => {
  it("merges top-level keys, null deletes, nested objects are replaced whole", () => {
    const prev = { a: 1, b: { x: 1, y: 2 }, c: "keep" };
    expect(mergePresence(prev, { a: 2, b: { x: 9 }, c: null, d: true })).toEqual({ a: 2, b: { x: 9 }, d: true });
    expect(prev).toEqual({ a: 1, b: { x: 1, y: 2 }, c: "keep" });
  });

  it("a null patch clears", () => {
    expect(mergePresence({ a: 1 }, null)).toEqual({});
  });

  it("a __proto__ key stays data and never changes the prototype", () => {
    const out = mergePresence({}, JSON.parse('{"__proto__":{"polluted":true}}')) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect((out as { polluted?: unknown }).polluted).toBeUndefined();
    expect(JSON.stringify(out)).toBe('{"__proto__":{"polluted":true}}');
  });
});

describe("checkDisplayName", () => {
  it("trims, returns NFC, and takes 1 to 32 characters", () => {
    expect(checkDisplayName("  Ana  ")).toBe("Ana");
    expect(checkDisplayName("Jose\u0301")).toBe("Jos\u00e9");
    expect(checkDisplayName("x".repeat(32))).toHaveLength(32);
    expect(checkDisplayName("\u{1F600}".repeat(32))).toBeTruthy();
  });

  it("refuses empty, too long, control, bidi and zero-width characters", () => {
    for (const bad of ["", "   ", "x".repeat(33), 7, null, "a\nb", "Ana\u202Egnp.exe", "A\u200Bna", "A\u2066na", "a\u0007"]) {
      expect(codeOf(() => checkDisplayName(bad))).toBe("INVALID_DATA");
    }
  });
});

describe("dedupeName", () => {
  it("numbers a name another person already shows", () => {
    expect(dedupeName("Ana", new Set())).toBe("Ana");
    expect(dedupeName("Ana", new Set(["Ana"]))).toBe("Ana (2)");
    expect(dedupeName("Ana", new Set(["Ana", "Ana (2)"]))).toBe("Ana (3)");
  });
});

describe("ids and keys", () => {
  const space = { name: "s1", createdAt: 1000 };

  it("roomKey is 32 hex, stable, and differs by namespace and Space generation", () => {
    const k = roomKey(space, "doc1");
    expect(k).toMatch(/^[0-9a-f]{32}$/);
    expect(roomKey(space, "doc1")).toBe(k);
    expect(roomKey(space, "doc2")).not.toBe(k);
    expect(roomKey({ name: "s1", createdAt: 1001 }, "doc1")).not.toBe(k);
    expect(roomKey({ name: "s2", createdAt: 1000 }, "doc1")).not.toBe(k);
  });

  it("peerId is per user per Space, never the user id", () => {
    const p = peerId("u1", space);
    expect(p).toMatch(/^p_[A-Za-z0-9_-]{16}$/);
    expect(peerId("u1", space)).toBe(p);
    expect(peerId("u2", space)).not.toBe(p);
    expect(peerId("u1", { name: "s2", createdAt: 1000 })).not.toBe(p);
    expect(p).not.toContain("u1");
  });

  it("newConnId is random", () => {
    const a = newConnId();
    expect(a).toMatch(/^c_[A-Za-z0-9_-]{16}$/);
    expect(newConnId()).not.toBe(a);
  });
});
