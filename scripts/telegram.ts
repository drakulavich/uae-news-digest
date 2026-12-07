import config from "../telegram.config.json";
import { parseRss } from "../src/pipeline/rss";
import { articleSchema, canonical, deliver, localDay, render, select, telegramPost, type Receipt } from "./telegram-lib";
import { downloadPhoto } from "./telegram-photo";
import { collectAuto } from "./telegram-auto";

const root = new URL("../", import.meta.url).pathname;
process.chdir(decodeURIComponent(process.platform === "win32" ? root.replace(/^\//, "") : root));
const mode = Bun.argv[2] ?? "preview";
if (!["preview", "send", "watch", "poll", "republish", "auto", "auto-preview", "fix-photos", "urgent"].includes(mode))
  throw new Error("Неизвестный режим Telegram.");
const state = config.stateDir;
await Bun.$`mkdir -p ${state}`.quiet();
const sentPath = `${state}/sent.jsonl`;
const pendingPath = `${state}/pending.json`;
async function receipts(): Promise<Receipt[]> {
  if (!(await Bun.file(sentPath).exists())) return [];
  return (await Bun.file(sentPath).text())
    .split(/\r?\n/)
    .filter(Boolean)
    .map((s) => JSON.parse(s));
}
async function poll(): Promise<void> {
  const candidates = [];
  for (const url of config.feeds) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error();
      candidates.push(
        ...parseRss(await response.text()).filter(
          (x) => x.pubDate && Date.parse(x.pubDate) <= Date.now() && Date.now() - Date.parse(x.pubDate) <= config.maxAgeHours * 3600000,
        ),
      );
    } catch {
      console.error(`Не удалось прочитать RSS ${url}; повтор через ${config.pollSeconds} сек.`);
    }
  }
  await Bun.write(`${state}/candidates.json`, JSON.stringify(candidates, null, 2));
  console.error(`RSS: ${candidates.length} кандидатов для ручной проверки в ${state}/candidates.json.`);
}
async function edition(send: boolean): Promise<void> {
  const queue = articleSchema.array().parse(await Bun.file(config.queue).json());
  const sent = await receipts();
  const auto = mode === "auto" || mode === "auto-preview";
  const now = Date.now();
  const today = sent.filter((entry) => localDay(Date.parse(entry.sentAt), config.timeZone) === localDay(now, config.timeZone));
  const limit = Math.max(0, Math.min(config.autoPostsPerRun, config.dailyPosts - today.filter((entry) => !entry.urgent).length));
  if (auto && limit > 0) {
    const backlog = Bun.file(`${state}/backlog.json`);
    const saved = (await backlog.exists()) ? articleSchema.array().parse(await backlog.json()) : [];
    const candidates = new Map(
      [...saved, ...(await collectAuto(config, sent))]
        .filter((entry) => now - Date.parse(entry.publishedAt) <= config.maxAgeHours * 3600000 && !sent.some((post) => post.url === canonical(entry.url)))
        .map((entry) => [canonical(entry.url), entry]),
    );
    if (send) await Bun.write(backlog, JSON.stringify([...candidates.values()], null, 2));
    const approvedUrls = new Set(queue.map((entry) => canonical(entry.url)));
    queue.push(...[...candidates.values()].filter((entry) => !approvedUrls.has(canonical(entry.url))));
  }
  const ordinary = !["republish", "fix-photos", "urgent"].includes(mode);
  const selection = ordinary
    ? { ...config, maxPosts: limit, preferredRegions: config.regions.filter((region) => !today.some((entry) => entry.region === region)) }
    : config;
  // The original edition occupies message IDs 2–5 in this channel.
  const originals = mode === "republish" ? sent.filter((entry) => [2, 3, 4, 5].includes(entry.messageId)) : [];
  const items =
    mode === "republish"
      ? select(
          queue.filter((entry) => originals.some((original) => original.url === canonical(entry.url))),
          sent.filter((entry) => !originals.includes(entry)),
          config,
        )
      : select(
          mode === "fix-photos"
            ? queue.filter((item) => sent.some((entry) => [10, 11].includes(entry.messageId) && entry.url === canonical(item.url)))
            : queue.filter((item) => (mode === "urgent" ? item.priority === "urgent" : item.priority !== "urgent")),
          mode === "fix-photos" ? [] : sent,
          selection,
          mode === "fix-photos" ? Date.parse("2026-12-02T21:41:00+03:00") : Date.now(),
        );
  console.log(`Выпуск: ${items.length} постов. ${new Date().toLocaleString("ru-RU", { timeZone: config.timeZone })} Europe/Minsk`);
  console.log(
    `Пропущены: ${config.regions.filter((r) => !items.some((x) => x.region === r)).join(", ") || "нет"}. Нет свежих проверенных неотправленных материалов либо достигнут лимит выпуска.`,
  );
  for (const item of items) console.log(`\n---\n${render(item, config.timeZone)}`);
  if (!send || !items.length) return;
  if (await Bun.file(pendingPath).exists())
    throw new Error("Осталась незавершённая отправка: проверьте канал и .local/telegram/pending.json перед повтором. Автоповтор заблокирован.");
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new Error("Запустите scripts/start-telegram.ps1 для безопасного ввода токена.");
  await deliver(
    items,
    async (item) => {
      // Validate source availability before creating an uncertain-send marker.
      let source: Response;
      try {
        source = await fetch(item.url, { signal: AbortSignal.timeout(20000), redirect: "error" });
        if (!source.ok) throw new Error();
      } catch {
        throw new Error(`Источник недоступен: ${item.url}. Отправка остановлена.`);
      }
      const caption = item.photo && telegramPost(item, config.timeZone, item.photo.credit);
      let photo: Blob | undefined;
      if (item.photo && caption && caption.length <= 1024) {
        photo = await downloadPhoto(source, item.url, item.photo.url, config.photoHosts);
      } else {
        await source.body?.cancel();
      }
      if ((!photo || !caption) && mode !== "urgent") {
        console.error(`Пропускаю: нет подходящего фото или подпись слишком длинная — ${item.url}`);
        return 0;
      }
      const form = photo && caption ? new FormData() : undefined;
      if (form && photo && caption) {
        form.set("chat_id", config.chatId);
        form.set("caption", caption.html);
        form.set("parse_mode", "HTML");
        form.set("show_caption_above_media", "false");
        form.set("photo", photo, photo.type === "image/png" ? "photo.png" : "photo.jpg");
      }
      if (mode === "fix-photos" && form && caption) {
        const original = sent.find((entry) => [10, 11].includes(entry.messageId) && entry.url === canonical(item.url));
        if (!original) return 0;
        form.delete("caption");
        form.delete("parse_mode");
        form.delete("show_caption_above_media");
        form.set("message_id", String(original.messageId));
        form.set("media", JSON.stringify({ type: "photo", media: "attach://photo", caption: caption.html, parse_mode: "HTML" }));
        const result = await fetch(`https://api.telegram.org/bot${token}/editMessageMedia`, { method: "POST", body: form, signal: AbortSignal.timeout(30000) })
          .then((response) => response.json() as Promise<{ ok?: boolean; description?: string }>)
          .catch(() => undefined);
        if (!result?.ok && !result?.description?.includes("message is not modified"))
          throw new Error(`Telegram не подтвердил обновление поста №${original.messageId}.`);
        console.error(`Фото добавлено к посту №${original.messageId}.`);
        return 0;
      }
      await Bun.write(pendingPath, JSON.stringify({ url: canonical(item.url), title: item.title, startedAt: new Date().toISOString() }, null, 2));
      let response: Response;
      try {
        response = await fetch(`https://api.telegram.org/bot${token}/${form ? "sendPhoto" : "sendMessage"}`, {
          method: "POST",
          signal: AbortSignal.timeout(30000),
          headers: form ? undefined : { "Content-Type": "application/json" },
          body:
            form ??
            JSON.stringify({
              chat_id: config.chatId,
              text: telegramPost(item, config.timeZone).html,
              parse_mode: "HTML",
              link_preview_options: { is_disabled: true },
            }),
        });
        const body = (await response.json()) as { ok?: boolean; result?: { message_id: number }; error_code?: number };
        if (!body.ok || !body.result?.message_id) {
          if (body.ok === false && response.status < 500) await Bun.file(pendingPath).delete();
          throw new Error();
        }
        return body.result.message_id;
      } catch {
        throw new Error("Telegram не подтвердил отправку. Проверьте токен, права бота и канал; при pending.json автоматический повтор запрещён.");
      }
    },
    async (receipt) => {
      const previous = (await Bun.file(sentPath).exists()) ? await Bun.file(sentPath).text() : "";
      await Bun.write(sentPath, previous + JSON.stringify(receipt) + "\n");
      await Bun.file(pendingPath).delete();
      console.error(`Отправлено: message_id=${receipt.messageId}`);
    },
  );
}
let lock: ReturnType<typeof Bun.file> | undefined;
async function releaseLock(): Promise<void> {
  if (!lock) return;
  const owned = lock;
  lock = undefined;
  await owned.delete();
  if (process.platform === "win32") {
    const cleanup = Bun.spawn(["powershell.exe", "-NoProfile", "-Command", "Remove-Item -LiteralPath $env:BLR_LOCK_PATH -ErrorAction Stop"], {
      env: { ...process.env, TELEGRAM_BOT_TOKEN: "", BLR_LOCK_PATH: `${state}/sender.lock` },
      stdout: "ignore",
      stderr: "inherit",
    });
    if ((await cleanup.exited) !== 0) throw new Error("Не удалось удалить пустую блокировку отправителя.");
  } else await Bun.$`rmdir ${state + "/sender.lock"}`.quiet();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    await releaseLock();
    process.exit(0);
  });
}
try {
  if (["send", "watch", "republish", "auto", "fix-photos", "urgent"].includes(mode)) {
    // mkdir is exclusive across processes; stale lock intentionally requires inspection.
    const result = await Bun.$`mkdir ${state + "/sender.lock"}`.quiet().nothrow();
    if (result.exitCode !== 0) throw new Error("Отправитель уже запущен либо остался sender.lock после сбоя. Проверьте процессы перед удалением блокировки.");
    lock = Bun.file(`${state}/sender.lock/owner.json`);
    await Bun.write(lock, JSON.stringify({ pid: process.pid }));
  }
  if (mode === "poll") await poll();
  else {
    await edition(mode !== "preview" && mode !== "auto-preview");
    if (mode === "watch") {
      console.error(
        `Режим отправки активен. Опрос каждые ${config.pollSeconds} сек.; Ctrl+C — остановка. Новые кандидаты требуют проверки и добавления в news/approved.json.`,
      );
      while (true) {
        await poll();
        await Bun.sleep(config.pollSeconds * 1000);
        await edition(true);
      }
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Ошибка Telegram-режима.");
  process.exitCode = 1;
} finally {
  await releaseLock();
}
