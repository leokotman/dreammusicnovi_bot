import type { Context, MiddlewareFn } from "telegraf";
import type { ConsentStore } from "./consent";
import type { PairingService } from "./service";
import { DIRECT_PAIRING_PREFIX, PAIRING_PREFIX, validAttempt } from "./protocol";

export const CONNECT = "website_connect";
const CONNECT_PROMPT = "Скопируйте код подключения из формы на сайте и вставьте его в ответ на это сообщение.";
export const DISCONNECT = "website_disconnect";
interface Dependencies {
  enabled: () => boolean;
  deliveryEnabled: () => boolean;
  consent: () => ConsentStore;
  pairing: () => PairingService;
  botId: () => string;
}

/** Username is deliberately unnecessary for revocation (users can remove it). */
function privateUser(from: Context["from"], chat: Context["chat"]): string | null {
  return from && from.is_bot === false && Number.isSafeInteger(from.id) && from.id > 0 &&
    chat?.type === "private" && chat.id === from.id ? String(from.id) : null;
}

/** Transport authentication belongs to the webhook/polling entry point. No update bodies are logged. */
export function pairingMiddleware(deps: Dependencies): MiddlewareFn<Context> {
  return async (ctx, next) => {
    const updateId = ctx.update.update_id;
    if (!Number.isSafeInteger(updateId) || updateId < 0) return next();
    const membership = "my_chat_member" in ctx.update ? ctx.update.my_chat_member : undefined;
    if (membership) {
      const userId = privateUser(membership.from, membership.chat);
      if (deps.deliveryEnabled() && userId && membership.new_chat_member.status === "kicked" &&
          membership.new_chat_member.user.is_bot === true && String(membership.new_chat_member.user.id) === deps.botId()) {
        // Propagate authority failures: webhook redelivery must retry a failed revocation.
        await deps.consent().revoke(userId, updateId);
      }
      return next();
    }
    const callback = "callback_query" in ctx.update ? ctx.update.callback_query : undefined;
    const disconnectCallback = callback && "data" in callback && callback.data === DISCONNECT;
    const connectCallback = callback && "data" in callback && callback.data === CONNECT;
    const message = ctx.message;
    const repliedTo = message && "reply_to_message" in message ? message.reply_to_message : undefined;
    const replyingWithCode = repliedTo && "text" in repliedTo && repliedTo.text === CONNECT_PROMPT &&
      repliedTo.from?.id === ctx.botInfo.id;
    const text = message && "text" in message ? message.text : "";
    const command = /^\/(start|connect|disconnect)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?\s*$/.exec(text);
    if (command?.[2] && command[2].toLowerCase() !== ctx.botInfo.username.toLowerCase()) return next();
    const connect = command?.[1] === "connect";
    const attempt = replyingWithCode && !command ? text.trim()
      : command?.[1] === "start" || connect ? command?.[3]?.trim() : undefined;
    const pairingStart = attempt?.startsWith(PAIRING_PREFIX) || attempt?.startsWith(DIRECT_PAIRING_PREFIX);
    const disconnect = disconnectCallback || command?.[1] === "disconnect";
    if (!pairingStart && !disconnect && !connect && !connectCallback && !replyingWithCode) return next();
    if (disconnectCallback || connectCallback) {
      try { await ctx.answerCbQuery(); }
      catch { /* An expired acknowledgement must not prevent the requested private-chat action. */ }
    }
    if (!deps.enabled()) {
      await ctx.reply("Подключение сайта пока недоступно. Заявку можно отправить без подключения Telegram.");
      return;
    }
    if (disconnect) {
      const userId = privateUser(ctx.from, ctx.chat);
      if (!userId) { await ctx.reply("Отключить сайт можно только в личном чате с ботом."); return; }
      // Do not acknowledge success or swallow a failed write; retry the authenticated update.
      await deps.consent().revoke(userId, updateId, true);
      await ctx.reply("Сайт отключён. Новые подтверждения заявок не будут отправляться. Уже отправленные сообщения и заявки сохраняются. Чтобы подключиться снова, создайте новую ссылку на сайте. Сообщение, которое уже отправлялось, ещё может прийти.");
      return;
    }
    if (!privateUser(ctx.from, ctx.chat)) {
      await ctx.reply("Подключить сайт можно только в личном чате с ботом.");
      return;
    }
    if (connectCallback || (connect && !attempt)) {
      await ctx.reply(CONNECT_PROMPT, { reply_markup: { force_reply: true } });
      return;
    }
    if (!validAttempt(attempt)) { await ctx.reply("Ссылка подключения недействительна. Создайте новую ссылку в форме на сайте."); return; }
    let code: string;
    try { code = await deps.pairing().start(attempt, { from: ctx.from, chat: ctx.chat }); }
    catch (error) {
      console.error("telegram-pairing-failed");
      let message = attempt.startsWith(DIRECT_PAIRING_PREFIX)
        ? "Не удалось подключить Telegram. Проверьте, что открыли код в аккаунте, указанном в форме, или скопируйте новый код, если срок подключения истёк. Заявку можно отправить без подключения."
        : "Не удалось подготовить код. Создайте новую ссылку в исходной форме или отправьте заявку без подключения Telegram.";
      if (error instanceof Error && error.message === "username-required")
        message = "Добавьте имя пользователя в настройках Telegram и снова откройте ссылку из формы. Заявку также можно отправить без подключения.";
      if (error instanceof Error && error.message === "consent-revoked")
        message = "Эта ссылка создана до отключения сайта или слишком близко к нему. Подождите немного и создайте новую ссылку в форме. Заявку также можно отправить без подключения Telegram.";
      await ctx.reply(message);
      return;
    }
    if (attempt.startsWith(DIRECT_PAIRING_PREFIX)) {
      await ctx.reply("Вернитесь к форме на сайте, чтобы завершить подключение Telegram. Подключение позволяет боту присылать подтверждение и детали новых заявок. Отключить сайт: /disconnect");
      return;
    }
    // Never include form details or a return link. Sending failure remains retryable.
    await ctx.reply(`Код подключения сайта: ${code}\n\nВведите его только в той форме, где вы начали подключение. Не передавайте код другим людям. Если вы не начинали подключение, не вводите код. Код действует до 10 минут. Подключение разрешает подтверждения новых заявок, но не даёт доступа к прошлым. Отключить сайт: /disconnect`);
  };
}
