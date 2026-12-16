import { expect, test } from "./fixtures";

test.skip(process.env.FACET_EDITION !== "owl", "Codex preview only");

test("popup assigns one blank tab even when its new ID is temporarily unavailable", async ({
  facet,
}) => {
  const w = await facet.container("Orange");
  await facet.api("updateContainer", w.id, { color: "orange" });
  const before = facet.ctx.pages().length;
  // Simulate the Owl lookup error only in this disposable test worker.
  await facet.inWorker(() => {
    const g = globalThis as any;
    const tabs = g.chrome.tabs;
    const create = tabs.create;
    const get = tabs.get;
    let id: number | undefined;
    let misses = 0;
    tabs.create = async (props: { url: string }) => {
      const tab = await create.call(tabs, props);
      if (props.url === "about:blank") id = tab.id;
      return tab;
    };
    tabs.get = async (requested: number) => {
      if (id === requested && misses < 2) {
        misses++;
        throw new Error(`No tab with id: ${requested}.`);
      }
      return get.call(tabs, requested);
    };
    g.finishOwlTest = () => {
      tabs.get = get;
      tabs.create = create;
      delete g.finishOwlTest;
      return misses;
    };
  }, null);
  let id: number;
  let misses: number;
  try {
    id = await facet.api<number>("newTabInContainer", w.id);
  } finally {
    misses = await facet.inWorker(
      () => (globalThis as any).finishOwlTest(),
      null,
    );
  }
  expect(misses).toBe(2);
  expect(await facet.api("getTabContainer", id)).toBe(w.id);
  expect((await facet.tabInfo(id)).url).toBe("about:blank");
  expect(facet.ctx.pages().length).toBe(before + 1);
});
