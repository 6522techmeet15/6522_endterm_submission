import { describe, expect, it } from "vitest";
import { isFramed, orbHues } from "@/lib/utils";

describe("clickjacking protection", () => {
  it("a page in its own tab is not framed", () => {
    const win = {} as { self: unknown; top: unknown };
    win.self = win;
    win.top = win;
    expect(isFramed(win)).toBe(false);
  });

  it("a page inside another site's frame is detected", () => {
    const outer = {};
    const win = { self: {} as unknown, top: outer };
    win.self = win;
    expect(isFramed(win)).toBe(true);
  });

  it("a browser that throws when asked counts as framed", () => {
    const win = {
      get self(): unknown {
        return this;
      },
      get top(): unknown {
        throw new Error("blocked");
      },
    };
    expect(isFramed(win)).toBe(true);
  });
});

it("orbHues is stable, differs for a lookalike with the same ends, and is null for no address", () => {
  const a = orbHues("0x70997970C51812dc3A010C7d01b50e0d17dc79C8")!;
  expect(orbHues("0x70997970c51812dc3a010c7d01b50e0d17dc79c8")).toEqual(a);
  expect(orbHues("0x7099797000000000000000000000000000079C8")).not.toEqual(a);
  expect(a[0]).not.toBe(a[1]);
  expect(orbHues("0x")).toBeNull();
});
