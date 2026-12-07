import { parseRss } from "../src/pipeline/rss";
import { canonical, type Article, type Receipt } from "./telegram-lib";

const regionPatterns: Record<string, RegExp> = {
  Брестская: /брестск\p{L}* област|(?:^|\s)(?:брест[ае]?|каменц[еа]|пинск[ае]?|кобрин[ае]?|баранович[аи][х]?)(?!\p{L})/iu,
  Витебская: /витебск\p{L}* област|витебск[ае]?(?!\p{L})|новополоцк[ае]?(?!\p{L})|браславск\p{L}* район/iu,
  Гомельская: /гомельск\p{L}* област|гомел[ьея]+(?!\p{L})|речиц[аеы](?!\p{L})|мозыр[ьея]+(?!\p{L})/iu,
  Гродненская: /гродненск\p{L}* област|гродно(?!\p{L})|лидск\p{L}* район|новогрудк[ае](?!\p{L})/iu,
  Минская: /минск\p{L}* област|солигорск[ае]?(?!\p{L})|молодечно(?!\p{L})|фанипол[ьея]+(?!\p{L})/iu,
  Могилёвская: /могил[её]вск\p{L}* област|могил[её]в[ае]?(?!\p{L})|бобруйск[ае]?(?!\p{L})/iu,
};

export async function collectAuto(config: { feeds: string[]; sourceHosts: string[]; maxAgeHours: number }, sent: Receipt[]): Promise<Article[]> {
  const seen = new Set(sent.map((entry) => canonical(entry.url)));
  const now = Date.now();
  const feeds = await Promise.all(
    config.feeds.map(async (feed) => {
      try {
        const response = await fetch(feed, { signal: AbortSignal.timeout(10000) });
        if (!response.ok) throw new Error();
        return parseRss(await response.text());
      } catch {
        console.error(`RSS недоступен: ${feed}`);
        return [];
      }
    }),
  );
  const candidates = new Map<string, { title: string; url: string; region: string; date: number }>();
  for (const item of feeds.flat()) {
    if (!item.link || !item.title || item.title.length > 250) continue;
    if (/какой будет погода|прогноз погоды|выявлен и привлечен к ответственности/iu.test(item.title)) continue;
    const url = URL.parse(item.link);
    const date = Date.parse(item.pubDate ?? "");
    if (!url || url.protocol !== "https:" || url.port || url.username || url.password || !config.sourceHosts.includes(url.hostname)) continue;
    if (!Number.isFinite(date) || date > now || now - date > config.maxAgeHours * 3600000 || seen.has(canonical(url.href))) continue;
    const regions = Object.keys(regionPatterns).filter((region) => regionPatterns[region].test(item.title));
    const national =
      url.hostname === "belta.by" &&
      (url.pathname.startsWith("/president/view/") ||
        /лукашенко|совмин белоруссии|совмин беларуси|министр\p{L}* беларуси|правительств\p{L}* беларуси/iu.test(item.title));
    const region = regions.length === 1 ? regions[0] : national ? "Беларусь" : undefined;
    if (region) candidates.set(canonical(url.href), { title: item.title, url: url.href, region, date });
  }
  const drafts = await Promise.all(
    [...candidates.values()]
      .sort((a, b) => b.date - a.date)
      .slice(0, 20)
      .map(async (item): Promise<Article | undefined> => {
        try {
          const response = await fetch(item.url, { signal: AbortSignal.timeout(12000), redirect: "error" });
          if (!response.ok) return;
          let summary = "";
          let image = "";
          let restricted = false;
          await new HTMLRewriter()
            .on('meta[property="og:description"], meta[name="description"]', {
              element(element) {
                if (element.getAttribute("property") || !summary) summary = element.getAttribute("content") ?? "";
              },
            })
            .on('meta[property="og:image"]', {
              element(element) {
                image ||= element.getAttribute("content") ?? "";
              },
            })
            .transform(response)
            .text()
            .then((html) => {
              restricted = /перепечатка данного материала.{0,150}запрещен/isu.test(html);
            });
          summary = summary.replace(/\s+/g, " ").trim();
          summary = summary.replace(/\s*Свежие новости Могил[её]ва и области\.\s*Эксклюзивные репортажи и интервью\.?$/iu, "").trim();
          if (!/[.!?…][»”"]?$/.test(summary)) return;
          if (restricted || !image || summary.length < 45 || summary.length > 650 || summary === item.title || /<[^>]+>/.test(summary)) return;
          return {
            title: item.title,
            url: item.url,
            region: item.region,
            summary,
            publishedAt: new Date(item.date).toISOString(),
            verified: true,
            evidence: "Автоматически: заголовок RSS и описание на странице источника.",
            photo: { credit: "иллюстрация из материала источника", url: new URL(image, item.url).href },
          };
        } catch {
          return;
        }
      }),
  );
  return drafts.filter((item): item is Article => item !== undefined);
}
