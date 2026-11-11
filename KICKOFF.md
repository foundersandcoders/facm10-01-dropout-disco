# Kickoff prompt (paste into your main coding-agent session)

You are the orchestrator for building the system described in `FACTORY.md`.

1. Read `FACTORY.md`, everything in `contracts/`, and all three files in `briefs/`.
2. Do the scaffolding yourself (FACTORY.md section 9, step 1). Copy `contracts/schema.sql`
   and `contracts/types.ts` into `src/db/schema.sql` and `src/types.ts` unchanged.
3. Then launch three sub-agents in parallel, one per brief (A, B, C). Give each its brief
   verbatim plus the paths to `FACTORY.md` and `contracts/`. Each sub-agent may only write
   inside the folders its brief lists.
4. Nobody edits `src/types.ts` or `src/db/schema.sql` without stopping and telling me why.
   If a sub-agent thinks a contract is wrong, it reports back instead of working around it.
5. When all three report done, wire `src/main.ts`, run the fake-channel end-to-end check
   in FACTORY.md section 10, and fix what breaks.
6. Before using any CLI or SDK for the headless coding agent or the Telegram/WhatsApp
   libraries, check their current docs. Do not guess flags or method names.

Report back with: what works, what is stubbed, and anything you assumed.
