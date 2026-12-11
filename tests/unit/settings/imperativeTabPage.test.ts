import { describe, expect, it } from "vitest";
import { ImperativeTabPage } from "../../../src/settings/definitions/ImperativeTabPage";

/** Just enough element for `display()`: it empties the container and adds two divs. */
function fakeEl(): HTMLElement {
  const el = { empty: () => undefined, createDiv: () => el } as unknown as HTMLElement;
  return el;
}

/** A page built without its constructor, which touches Obsidian's DOM. */
function page() {
  const refreshes: Array<() => void> = [];
  let renders = 0;
  let cleanups = 0;
  const instance = Object.create(ImperativeTabPage.prototype) as ImperativeTabPage;
  Object.assign(instance, {
    cleanup: null,
    shown: false,
    containerEl: fakeEl(),
    renderContent: (_el: HTMLElement, refresh: () => void) => {
      renders += 1;
      refreshes.push(refresh);
      return () => {
        cleanups += 1;
      };
    },
  });
  return { instance, refreshes, counts: () => ({ renders, cleanups }) };
}

describe("ImperativeTabPage refresh", () => {
  it("redraws when an earlier render asks, after a later render replaced it", () => {
    const { instance, refreshes, counts } = page();
    instance.display();
    refreshes[0]();
    expect(counts().renders).toBe(2);
    // The first render's refresh, held by a sign-in that waited on the browser.
    refreshes[0]();
    expect(counts().renders).toBe(3);
  });

  it("does nothing once the page is hidden", () => {
    const { instance, refreshes, counts } = page();
    instance.display();
    instance.hide();
    refreshes[0]();
    expect(counts()).toEqual({ renders: 1, cleanups: 1 });
  });
});
