import config from "../telegram.config.json";
import { localDay, type Receipt } from "./telegram-lib";

type Update = { update_id: number; message?: { date: number; chat: { id: number; type: string }; from?: { id: number }; text?: string } };
const button = "Добавить новости";
const ownerFile = Bun.file(`${config.stateDir}/control-owner.json`);
const cursorFile = Bun.file(`${config.stateDir}/control-cursor.txt`);
const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new Error("Запустите режим control через PowerShell-лаунчер.");
const lock = `${config.stateDir}/control.lock`;
await Bun.$`mkdir -p ${config.stateDir}`.quiet();
if ((await Bun.$`mkdir ${lock}`.quiet().nothrow()).exitCode !== 0) throw new Error("Пульт уже запущен или осталась блокировка control.lock.");
const release = async () => {
  if (process.platform !== "win32") await Bun.$`rmdir ${lock}`.quiet();
  else
    await Bun.spawn(["powershell.exe", "-NoProfile", "-Command", "Remove-Item -LiteralPath $env:BLR_LOCK_PATH -ErrorAction Stop"], {
      env: { ...process.env, TELEGRAM_BOT_TOKEN: "", BLR_LOCK_PATH: lock },
      stdout: "ignore",
      stderr: "inherit",
    }).exited;
};
let stopping = false;
let job: ReturnType<typeof Bun.spawn> | undefined;
const stop = () => {
  stopping = true;
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

async function telegram<T>(method: string, payload: object): Promise<T> {
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      signal: AbortSignal.timeout(35000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = (await response.json()) as { ok: boolean; result: T };
    if (response.ok && data.ok) return data.result;
    throw new Error(String(response.status));
  } catch (error) {
    const status = error instanceof Error && /^\d{3}$/.test(error.message) ? ` (${error.message})` : "";
    throw new Error(`Telegram: вызов ${method} не прошёл${status}.`);
  }
}
const send = (chat: number, text: string) =>
  telegram("sendMessage", {
    chat_id: chat,
    text,
    reply_markup: { keyboard: [[{ text: button }]], resize_keyboard: true, is_persistent: true },
  });

try {
  let owner = (await ownerFile.exists()) ? Number((await ownerFile.json()).id) : undefined;
  if (owner !== undefined && (!Number.isSafeInteger(owner) || owner <= 0)) throw new Error("Повреждён файл привязки аккаунта.");
  let offset = (await cursorFile.exists()) ? Number(await cursorFile.text()) : 0;
  const started = Math.floor(Date.now() / 1000);
  const code = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  if (!owner) console.log(`Открой личку @blrnewsdigestbot и отправь одну команду: /start ${code}`);
  else console.log("Пульт подключён. Открой @blrnewsdigestbot и нажми «Добавить новости» или отправь /start.");
  while (!stopping) {
    try {
      const updates = await telegram<Update[]>("getUpdates", { offset, timeout: 15, allowed_updates: ["message"] });
      for (const update of updates) {
        if (stopping) break;
        offset = update.update_id + 1;
        await Bun.write(cursorFile, String(offset));
        const message = update.message;
        if (!message?.from || message.chat.type !== "private" || message.from.id !== message.chat.id || message.date < started) continue;
        const user = message.from.id;
        if (!owner && message.text === `/start ${code}`) {
          await Bun.write(ownerFile, JSON.stringify({ id: user }));
          owner = user;
          await send(user, "Аккаунт привязан. Кнопка запускает один выпуск.");
        } else if (user === owner && message.text === "/start") {
          await send(user, "Пульт канала. Нажми кнопку, чтобы запустить выпуск.");
        } else if (user === owner && message.text === button) {
          if (job) continue;
          await send(user, "📰 Собираю выпуск…\n📷 Ищу фотографии к свежим новостям. Как закончу, пришлю итог.");
          const child = Bun.spawn([process.execPath, "scripts/telegram.ts", "auto"], { stdout: "pipe", stderr: "pipe" });
          job = child;
          void Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
            .then(async ([exitCode, output, log]) => {
              console.log(output);
              console.error(log);
              const count = [...log.matchAll(/^Отправлено: message_id=/gm)].length;
              if (!stopping) {
                const journal = Bun.file(`${config.stateDir}/sent.jsonl`);
                const day = localDay(Date.now(), config.timeZone);
                const entries: Receipt[] = (await journal.exists())
                  ? (await journal.text())
                      .split(/\r?\n/)
                      .filter(Boolean)
                      .map((line) => JSON.parse(line))
                  : [];
                const used = entries.filter((entry) => !entry.urgent && localDay(Date.parse(entry.sentAt), config.timeZone) === day).length;
                const remaining = Math.max(0, config.dailyPosts - used);
                const result =
                  exitCode !== 0
                    ? `⚠️ Выпуск прервался. Опубликовано: ${count}. Подробности в терминале.`
                    : count
                      ? `✅ Выпуск в канале! Новых постов: ${count}.`
                      : remaining === 0
                        ? "🏁 Дневной лимит исчерпан."
                        : "🔎 Свежих подходящих новостей с фото пока нет.";
                await send(user, `${result}\n📊 За сегодня: ${used} из ${config.dailyPosts}\n🎯 Осталось до полуночи: ${remaining}`);
              }
            })
            .catch(() => console.error("Не удалось вернуть статус выпуска в Telegram."))
            .finally(() => {
              job = undefined;
            });
        }
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Ошибка пульта.");
      if (!stopping) await Bun.sleep(3000);
    }
  }
} finally {
  if (job) await job.exited;
  await release();
}
