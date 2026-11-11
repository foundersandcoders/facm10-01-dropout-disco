# Channels

A channel adapter turns chat messages into `InboundMessage`s and sends `OutboundMessage`s
(`Channel` in `src/types.ts`). `createChannel` picks one from `CHANNEL`.

Every adapter hands inbound messages to the shared handler from `createIngest`, which
writes the `events` row first (with `allowed` from `ALLOWED_SENDERS`) and only then tells
intake, and only for allowed senders.

## fake

Replays a JSONL transcript (`FAKE_TRANSCRIPT`) at `FAKE_SPEED` times real speed and prints
both directions to stdout.

```
{"t": 0, "senderId": "u1", "senderName": "Mina", "text": "a shared shopping list"}
{"t": 10, "flush": true}
{"t": 20, "senderId": "u3", "senderName": "Jo", "text": "link is fine", "replyTo": "D1"}
```

- `t` is seconds from the start.
- `replyTo: "D1"` becomes a reply to the bot message that announced D1. If D1 does not
  exist or was never announced, the message is replayed without a reply id and a warning
  goes to stderr.
- `{"t": .., "flush": true}` runs `intake.flush()`, then waits for the build queue, the
  bus and the reporter before the next line.
- `channel.done` resolves when the transcript is finished.

## telegram

Long polling with [grammY](https://grammy.dev), one group chat.

Setup:

1. Create a bot with @BotFather and put the token in `TELEGRAM_BOT_TOKEN`.
2. **Turn privacy mode off**: @BotFather, `/setprivacy`, pick the bot, `Disable`. With
   privacy mode on (the default) a bot in a group only receives commands and replies to
   its own messages, so the factory would miss almost everything. If the bot was already
   in the group when you changed this, remove it and add it again; Telegram only applies
   the change on re-add. (Making the bot a group admin also lets it see all messages.)
   The adapter logs a warning at startup if privacy mode is still on.
3. Add the bot to the group.
4. Set `TELEGRAM_CHAT_ID` to the group's chat id (a negative number). Messages from any
   other chat are dropped by the adapter and not logged.
5. Set `ALLOWED_SENDERS` to the Telegram user ids of the people who may steer the build
   (or `*`).

If `TELEGRAM_CHAT_ID` is empty, the adapter ignores private chats and locks on to the
first group or supergroup it receives a message from, for the life of the process. It
logs that chat id so you can pin it. Set the id in any setup where the bot could be
added to more than one group.

Notes:

- `senderId` is the Telegram user id, `chatId` the chat id, `externalId` the message id,
  all as strings.
- Only new text messages (and captions) are read. Edits, stickers, photos without
  captions and service messages are ignored.
- Messages sent while the factory was down are delivered when it starts again.
- Only one process may poll a bot token at a time; a second one gets a 409 from Telegram.
- If a group is upgraded to a supergroup its chat id changes; update `TELEGRAM_CHAT_ID`.
- Outbound text over 4096 characters is truncated. A flood-control (429) reply is retried
  once after the wait Telegram asks for.

Not tested against the live API in this repo (no token in CI). The message mapping and
the adapter's use of the bot are unit-tested with a stand-in bot.

## whatsapp

Stub; `start` throws. See the comment in `whatsapp.ts` for the options and their risks.
