// @vitest-environment jsdom
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoGrow } from "@/features/chat/hooks/use-auto-grow";
import { act, render, screen } from "../../../test-utils";

function Box({ value }: { value: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(ref, value, 200);
  return <textarea ref={ref} aria-label="box" value={value} readOnly />;
}

/** The test DOM lays nothing out: the text's height is what the test says. */
let textHeight = 44;
const box = () => screen.getByRole("textbox", { name: "box" }) as HTMLTextAreaElement;
vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockImplementation(() => textHeight);

afterEach(() => {
  textHeight = 44;
  vi.unstubAllGlobals();
});

describe("useAutoGrow", () => {
  it("fits the text with no scrollbar below the maximum, and scrolls only past it", () => {
    const { rerender } = render(<Box value="hi" />);
    expect(box().style.height).toBe("44px");
    expect(box().style.overflowY).toBe("hidden");
    textHeight = 200;
    rerender(<Box value={"hi\n".repeat(8)} />);
    expect([box().style.height, box().style.overflowY]).toEqual(["200px", "hidden"]);
    textHeight = 260;
    rerender(<Box value={"hi\n".repeat(11)} />);
    expect([box().style.height, box().style.overflowY]).toEqual(["200px", "auto"]);
  });

  it("measures again when the box's width changes, with the same text", () => {
    let onResize = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          onResize = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    render(<Box value="a long line" />);
    expect(box().style.height).toBe("44px");
    textHeight = 68; // narrower: the line wraps
    act(() => onResize());
    expect([box().style.height, box().style.overflowY]).toEqual(["68px", "hidden"]);
  });

  it("measures again once the web font has loaded", async () => {
    let loaded = () => {};
    const ready = new Promise<void>((r) => (loaded = r));
    Object.defineProperty(document, "fonts", { configurable: true, value: { ready } });
    try {
      render(<Box value="hi" />);
      textHeight = 48;
      await act(async () => {
        loaded();
        await ready;
      });
      expect(box().style.height).toBe("48px");
    } finally {
      delete (document as { fonts?: unknown }).fonts;
    }
  });
});
