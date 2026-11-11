# Brief C: Channels and reporter

Read `FACTORY.md` (sections 2, 7) and `contracts/` first.

**You own:** `src/channels/`, `src/reporter/`, `test/channels.test.ts`,
`test/reporter.test.ts`. Read-only elsewhere.

## Build
1. `channels/ingest.ts`: shared inbound handler. Writes the event row first (with
   `allowed` set from `ALLOWED_SENDERS`), then calls `intake.onEvent(id)` only if allowed.
2. `channels/fake.ts`: replays a JSONL transcript (`{t, senderId, senderName, text,
   replyTo?}` where `t` is seconds from start) with a speed multiplier; `send` prints to
   stdout and returns an incrementing id. `replyTo: "D1"` resolves to that decision's
   `announced_external_id`. A line `{t, flush: true}` forces `intake.flush()` and then
   waits for `buildQueue.idle()`.
3. `channels/telegram.ts`: long polling, one group chat. Check the library's current
   docs. Note in the README that the bot's privacy mode must be off to see all group messages.
4. `channels/whatsapp.ts`: stub implementing `Channel` that throws on `start`, with a
   comment comparing the realistic options for group chats and their risks.
5. `reporter/`: subscribes to every `FactoryEvent` and formats messages per FACTORY.md
   section 7. Stores each outbound message in `events` (direction `out`). When it
   announces a decision, saves the returned externalId to `decisions.announced_external_id`
   so replies can be matched. Enforces the noise limit; over-limit messages are queued
   and merged into the next allowed send, except answers, which always go.

## Test
Fake channel replays in order and honours flush lines. Reporter formats each event
type, batches decisions, and holds back messages over the limit.

## Done when
Tests pass and `CHANNEL=fake` prints a readable conversation for the basic transcript.
