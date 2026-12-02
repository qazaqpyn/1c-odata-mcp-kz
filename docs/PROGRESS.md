# Progress: Kazakhstan accounting workflows

Updated 2026-12-03. Branch `kz-workflows` (from `malikyantizhanov/1c-odata-mcp-kz` at `68c6555`).
Detailed design: [KZ-WORKFLOWS-PLAN.md](KZ-WORKFLOWS-PLAN.md).

## Where we are

| | Status |
|---|---|
| Code | Phase 0 and Phase 1 (bank statements) written |
| Tests | 994 pass, 7 skipped (954 before changes). Lint and formatting clean |
| Committed | **No** — all changes are local, uncommitted |
| Tried on a real 1С base | **No** — only against the in-memory fake 1С in tests |
| Node for tests | 22 (`nvm use 22`); the test runner needs Node ≥ 20.19 |

## Workflows

| Workflow | Status |
|---|---|
| W1 Разноска банковских выписок | **Built, untested on real data** (1C txt format only) |
| W2 Поступление по входящему ЭСФ | Not started |
| W3 Реализация по счёту → АВР, накладная | Mostly existed in the fork; planned additions not started |

## Done

### Phase 0 — safety

- [x] Baseline recorded: 954 passed, 7 skipped
- [x] `READ_ONLY` defaults to `true`; writing needs `READ_ONLY=false` **and** `writable: true`
- [x] `TOOLS_ALLOW` for stdio: only listed tools are exposed; unknown name stops startup
- [x] `ODATA_WRITE_DOCUMENTS`: only listed document types can be created, changed or posted
- [x] Example configs ship with `writable: false`; docs updated

### Phase 1 — bank statements

- [x] Parser for `1CClientBankExchange` (UTF-8, Windows-1251, CP866); rejects the whole file if
  balances don't add up
- [x] Files read only from `ODATA_BANK_INBOX` (symlinks and paths outside refused, 10 MB limit)
- [x] Matching per row: counterparty by БИН/ИИН and ИИК; existing payments incl. unposted ones;
  contract only if unambiguous or agreed by history; accounts only from a past payment with the
  **same contract**, a rule, or the user's choice
- [x] Duplicate protection: journal step per row, document reference derived from the row,
  `[src:bank:…]` mark in the comment
- [x] Unpaid платёжка already in 1С is marked paid instead of creating a second one
- [x] Posting with a check that the statement totals equal the posted documents
- [x] Per-base rules (local file): save, list, delete
- [x] Tools: `read.bank.parse_statement`, `read.bank.match_statement`,
  `write.bank.create_from_statement`, `write.bank.post_batch`, `read.bank.list_rules`,
  `write.bank.save_rule`, `write.bank.delete_rule`
- [x] Tests, contract fixtures, manifest, README

## Not done

| Item | Why / what it needs |
|---|---|
| Code review of the fork (0.2) | Time; should happen before real credentials are used |
| Port safety fixes from the original project (0.7) | Fork is ~400 commits behind; list first, then decide |
| `$metadata` snapshot (0.8) | Needs a test copy of the base |
| Excel and PDF statements | Needs sample files per bank |
| One payment split across several invoices | Design needed |
| Taxes, funds, salary payments | Left as `manual` |
| Foreign-currency accounts | Left as `manual` |
| 1030 balance check against 1С | Only batch totals are compared now |
| W2 receipt from ЭСФ | Phase 2 |
| W3 partial shipment and follow-up step | Phase 3 |

## Unconfirmed assumptions

Must be checked on a test base before any real use:

1. 1С accepts a document reference (Ref_Key) that is not UUID version 1, and refuses a second
   document with the same reference.
2. Field names in Kazakh banks' export files (БИН, ИИК, КНП variants) match the parser's aliases.
3. Payment document field names in your release: `СчетОрганизации_Key`, `Контрагент_Key`,
   `РасшифровкаПлатежа`, `СчетУчетаРасчетовСКонтрагентом_Key`, `СтатьяДвиженияДенежныхСредств_Key`.
4. Setting `Оплачено` and `ДатаВыписки` at creation is acceptable to your accountant.

## Next steps

1. **Commit** the current work to `kz-workflows`.
2. **Get test material:** a copy of the base with OData and a separate 1С user; one month of real
   bank exports per bank; one correctly posted payment of each type.
3. **Check assumptions** on the test copy: snapshot `$metadata`, run the parser on real files,
   create one payment with a derived reference.
4. **Read-only trial:** `parse_statement` and `match_statement` on a full month; compare with how
   the accountant posted it. Record the share of `ready` rows and any wrong matches.
5. **Write trial:** create and post on the test copy; check 1030, 1210 and 3310 against the bank.
6. **Measure** minutes per statement line against manual work; decide whether to continue.
7. Then Phase 0 leftovers (review, upstream fixes), Excel/PDF parsers if needed, Phase 2 (ЭСФ),
   Phase 3 (sales).

## How to run the checks

```bash
nvm use 22
npm ci --ignore-scripts
npm run build && npm test && npm run lint
```

New code: `src/bank/`, `src/workflow/`, `src/tools/bank-statement.ts`, `src/config/tools-allow.ts`.
New tests: `test/bank-statement.test.ts`, `test/phase0-safety.test.ts`, `test/support/bank.ts`.
