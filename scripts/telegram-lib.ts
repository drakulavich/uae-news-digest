import { z } from "zod";

export const articleSchema = z.object({
  region: z.string().min(1),
  title: z.string().min(1).max(250),
  summary: z.string().min(1).max(2000),
  url: z.url(),
  publishedAt: z.iso.datetime({ offset: true }),
  verified: z.boolean(),
  evidence: z.string().min(1),
  priority: z.enum(["important", "urgent"]).optional(),
  eventId: z.string().trim().min(1).optional(),
  photo: z.object({ credit: z.string().trim().min(1).max(120), url: z.url().optional() }).optional(),
});
export type Article = z.infer<typeof articleSchema>;
export type Receipt = { url: string; title: string; messageId: number; sentAt: string; region?: string; urgent?: boolean; eventId?: string };
export const localDay = (instant: number, timeZone: string) => new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short" }).format(instant);
const words = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/ё/g, "е")
      .match(/[\p{L}\p{N}]{4,}/gu) ?? [],
  );
function similar(a: string, b: string): boolean {
  const left = words(a),
    right = words(b);
  const shared = [...left].filter((word) => right.has(word)).length;
  return shared >= 4 && shared / (left.size + right.size - shared) >= 0.65;
}
export function canonical(raw: string): string {
  const u = new URL(raw);
  u.hash = "";
  u.search = "";
  return u.href.replace(/\/$/, "");
}
const titleKey = (s: string) =>
  s
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, "");
export function select(
  items: Article[],
  seen: Receipt[],
  config: { regions: string[]; maxPosts: number; maxAgeHours: number; sourceHosts: string[]; preferredRegions?: string[] },
  now = Date.now(),
): Article[] {
  const regions = new Set<string>();
  const urls = new Set(seen.map((x) => canonical(x.url)));
  const titles = new Set(seen.map((x) => titleKey(x.title)));
  const events = new Set(seen.map((x) => x.eventId).filter(Boolean));
  const recent = seen.filter((x) => now - Date.parse(x.sentAt) <= 48 * 3600000);
  const chosen: Article[] = [];
  return items
    .filter(
      (x) =>
        x.verified &&
        config.regions.includes(x.region) &&
        new URL(x.url).protocol === "https:" &&
        config.sourceHosts.includes(new URL(x.url).hostname) &&
        Date.parse(x.publishedAt) <= now &&
        now - Date.parse(x.publishedAt) <= config.maxAgeHours * 3600000,
    )
    .sort(
      (a, b) =>
        Number(Boolean(b.priority)) - Number(Boolean(a.priority)) ||
        Number(config.preferredRegions?.includes(b.region) ?? false) - Number(config.preferredRegions?.includes(a.region) ?? false) ||
        Date.parse(b.publishedAt) - Date.parse(a.publishedAt),
    )
    .filter((x) => {
      if (regions.has(x.region) || urls.has(canonical(x.url)) || titles.has(titleKey(x.title))) return false;
      if (x.eventId && events.has(x.eventId)) return false;
      if ([...recent, ...chosen].some((other) => (!other.region || other.region === x.region) && similar(x.title, other.title))) return false;
      regions.add(x.region);
      urls.add(canonical(x.url));
      titles.add(titleKey(x.title));
      if (x.eventId) events.add(x.eventId);
      chosen.push(x);
      return true;
    })
    .slice(0, Math.min(5, config.maxPosts));
}
export function render(item: Article, timeZone: string): string {
  return postLines(item, timeZone).join("\n\n") + `\n${item.url}`;
}
const sourceNames: Record<string, string> = {
  "belta.by": "БЕЛТА",
  "evrace.by": "EVrace",
  "vb.by": "Вечерний Брест",
  "mogilevnews.by": "Могилёвские ведомости",
  "mogilev.media": "Mogilev.media",
  "grodnonews.by": "Гродненская правда",
  "gp.by": "Гомельская праўда",
  "mlyn.by": "МЛЫН",
  "vitvesti.by": "Витебские вести",
};
function postLines(item: Article, timeZone: string, credit?: string): string[] {
  const date = new Intl.DateTimeFormat("ru-RU", { timeZone, day: "numeric", month: "long" }).format(new Date(item.publishedAt));
  const host = new URL(item.url).hostname;
  return [
    titleWithEmoji(item.title),
    item.summary,
    [
      `📍 ${item.region === "Беларусь" ? item.region : item.region + " область"} · ${date}`,
      ...(credit ? [`Фото: ${credit}`] : []),
      `Источник: ${item.url.startsWith("https://t.me/navinykam/") ? "Каменец LIFE" : (sourceNames[host] ?? host)}`,
    ].join("\n"),
  ];
}
function titleWithEmoji(title: string): string {
  if (/^(?:\p{Extended_Pictographic}|\p{Regional_Indicator})/u.test(title)) return title;
  const topic = [
    [/лукашенко|министр|правительств|совмин|президент|переговор/iu, "🏛️"],
    [/спорт|теннис|турнир|чемпионат|хокке|футбол/iu, "🏅"],
    [/электромобил|зарядн/iu, "🔌"],
    [/дорог|поезд|автобус|транспорт/iu, "🚍"],
    [/завод|комплекс|логистик/iu, "🏭"],
    [/школ|колледж|учеб/iu, "🎓"],
  ] as const;
  return `${topic.find(([pattern]) => pattern.test(title))?.[1] ?? "📰"} ${title}`;
}
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export function telegramPost(item: Article, timeZone: string, credit?: string) {
  const [title, summary, footer] = postLines(item, timeZone, credit);
  const lines = footer.split("\n");
  const source = lines.pop() ?? "";
  return {
    length: [title, summary, footer].join("\n\n").length,
    html: `<b>${escapeHtml(title)}</b>\n\n${escapeHtml(summary)}\n\n${escapeHtml(lines.join("\n"))}\n<a href="${escapeHtml(item.url)}">${escapeHtml(source)}</a>`,
  };
}
export async function deliver(items: Article[], send: (item: Article) => Promise<number>, save: (receipt: Receipt) => Promise<void>): Promise<void> {
  for (const item of items) {
    const messageId = await send(item);
    if (messageId === 0) continue;
    await save({
      url: canonical(item.url),
      title: item.title,
      messageId,
      sentAt: new Date().toISOString(),
      region: item.region,
      urgent: item.priority === "urgent",
      eventId: item.eventId,
    });
  }
}
