# Expected intake output for basic.jsonl

Message numbers count only chat lines (flush lines excluded). `replyTo: "D1"` means
"reply to the bot message that announced D1"; the fake channel resolves it via
`decisions.announced_external_id`.

For this test, seed D1 deterministically: after batch 1, if the model did not raise a
decision about how the list is shared, the test inserts
`D1: "How do people access the shared list?" options ["shareable link","login"], default "shareable link"`.
If the model did raise it under another id, the test renumbers it to D1.
Any other decisions raised in batch 1 are allowed and ignored by the assertions.

| Batch | Msg | Sender | Expected action |
|---|---|---|---|
| 1 | 1 | Mina | new_request (seed; SPEC.md created) |
| 1 | 2 | Alex | ignore |
| 2 | 3 | Jo | confirm_decision D1 = shareable link |
| 2 | 4 | Alex | backlog |
| 3 | 5 + 6 | Alex, Jo | one conflict covering both; creates a contested decision; NO spec commit from this batch |
| 3 | 7 | Mina | ignore |
| 4 | 8 | Alex | confirm_decision on the conflict decision = disappear |
| 4 | 9 | Mina | concern on D1 (D1 unchanged) |
| 5 | 10 | Jo | scenario (steps mention adding an empty item; expected: nothing is added) |
| 5 | 11 | Mina | correct_decision D1 = name, no password |
| 5 | 12 | Alex | question (answer mentions build status) |

## Final state
- D1: status confirmed, chosen mentions "name", decided_by Mina; history has
  raised, confirmed (Jo), concern (Mina), corrected (Mina) in that order.
- Conflict decision: status confirmed, chosen mentions "disappear", decided_by Alex.
- backlog: 1 open row mentioning dark mode.
- scenarios: 1 active row.
- SPEC.md commits: batches 1, 2, 4, 5 each produce one; batch 3 produces none.
