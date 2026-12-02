import { expect, test } from "bun:test";
import { deliver, select, type Article, type Receipt } from "../../scripts/telegram-lib";
const config = { regions: ["A", "B", "C", "D", "E", "F"], maxPosts: 5, maxAgeHours: 24, sourceHosts: ["example.com"] };
const now = Date.parse("2026-12-02T21:00:00+03:00");
const article = (region: string, extra = {}): Article => ({
  region,
  title: region,
  summary: "test",
  url: `https://example.com/${region}`,
  publishedAt: "2026-12-02T18:00:00+03:00",
  verified: true,
  evidence: "checked",
  ...extra,
});
test("caps at five regions and excludes duplicates, unverified, old, future and capital", () => {
  expect(
    select(
      config.regions.map((r) => article(r)),
      [],
      config,
      now,
    ),
  ).toHaveLength(5);
  const items = [
    article("A"),
    article("A", { url: "https://example.com/other" }),
    article("Минск"),
    article("B", { verified: false }),
    article("C", { publishedAt: "2026-11-30T12:00:00Z" }),
    article("D", { publishedAt: "2026-12-03T12:00:00Z" }),
    article("E", { url: "https://unknown.test/a" }),
  ];
  expect(select(items, [], config, now).map((x) => x.region)).toEqual(["A"]);
});
test("dedupes persisted URLs and normalized titles across restarts", () => {
  const seen: Receipt[] = [{ url: "https://example.com/A/", title: "Already sent!", messageId: 1, sentAt: "today" }];
  expect(select([article("A", { url: "https://example.com/A?utm_source=x" }), article("B", { title: "already sent" })], seen, config, now)).toEqual([]);
});
test("records each success before next send and never records failed send", async () => {
  const events: string[] = [];
  await expect(
    deliver(
      [article("A"), article("B"), article("C")],
      async (x) => {
        events.push(`send ${x.region}`);
        if (x.region === "B") throw new Error("offline");
        return 42;
      },
      async (receipt) => {
        events.push(`save ${receipt.messageId}`);
      },
    ),
  ).rejects.toThrow("offline");
  expect(events).toEqual(["send A", "save 42", "send B"]);
});
test("stops if saving a successful delivery fails", async () => {
  let count = 0;
  await expect(
    deliver(
      [article("A"), article("B")],
      async () => ++count,
      async () => {
        throw new Error("disk full");
      },
    ),
  ).rejects.toThrow("disk full");
  expect(count).toBe(1);
});
