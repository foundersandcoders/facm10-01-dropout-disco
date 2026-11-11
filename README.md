# facm10-01-dropout-disco
FACM10 Dropout Disco, project 1

## Software factory

Builds one web app from a group chat. Spec: [FACTORY.md](FACTORY.md).

```
npm install
cp .env.example .env     # fill in ANTHROPIC_API_KEY, ALLOWED_SENDERS, ...
npm test                 # unit + scripted end-to-end; real-model tests skip without credentials
npm run demo             # offline replay of test/transcripts/basic.jsonl with scripted models
npm start                # CHANNEL=fake replays FAKE_TRANSCRIPT; CHANNEL=telegram runs the bot
```

Real-model checks: `INTAKE_TRANSCRIPT_RUNS=3 ANTHROPIC_API_KEY=... npx vitest run test/intake.test.ts`
and `RUN_AGENT_TESTS=1 npx vitest run test/build.test.ts` (needs a logged-in `claude` CLI or
`CODER_ANTHROPIC_API_KEY`, plus `bwrap` and `socat` for the coder sandbox).

Telegram setup, including turning the bot's privacy mode off: [src/channels/README.md](src/channels/README.md).
