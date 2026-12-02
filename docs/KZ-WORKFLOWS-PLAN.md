# Plan: bank statements, receipts from ЭСФ, sales documents (1С:Бухгалтерия для Казахстана)

Date: 2026-12-02. Status: **plan only**. No code changed, no dependencies installed, no tests run,
nothing tried against a 1C base. This file is the only change in the working tree (untracked).

- Repository: local clone of `malikyantizhanov/1c-odata-mcp-kz` (MIT)
- Base commit: `68c6555235ae2bd42fe863e31232107ca984d171` (v0.7.41), branch `kz-workflows`
- It is a fork of `evilbruce666/1c-odata-mcp`. When compared on GitHub it was 142 commits ahead and
  401 behind.

## Implementation status (2026-12-02)

Built on branch `kz-workflows`, not committed, **not tried on a real 1С base**. Tests run on Node 22
(the test runner needs Node ≥ 20.19): 994 pass, 7 skipped; lint and formatting clean.

| Item | Status | Where |
|---|---|---|
| 0.1 Baseline | Done: 954 passed, 7 skipped before changes | — |
| 0.3 `READ_ONLY` defaults to `true` | Done; docs and examples updated | `src/config/env.ts`, `src/write-status.ts` |
| 0.4 `TOOLS_ALLOW` in stdio | Done; unknown name stops startup | `src/config/tools-allow.ts`, `src/index.ts` |
| 0.5 `ODATA_WRITE_DOCUMENTS` | Done; applies to create/update/post and bank tools | `src/tools/capabilities.ts` |
| 0.6 Examples `writable: false` | Done | `databases.example.*`, `docs/TEAM.md` |
| 0.2 Code review, 0.7 upstream fixes, 0.8 `$metadata` snapshot | **Not done** (0.8 needs a test base) | — |
| W1 parser, 1C txt | Done; balances checked; row key excludes purpose | `src/bank/parse-1c.ts` |
| W1 matching | Done: counterparty by БИН/ИИН and ИИК; existing payments incl. unposted; strict accounts from a sample with the **same contract**; rules; `accept` for soft proposals | `src/bank/match.ts`, `src/bank/load.ts` |
| W1 duplicate protection | Done: journal step per row, Ref_Key derived from the row, `[src:bank:…]` mark | `src/workflow/mark.ts`, `src/odata/client.ts` (`prepareCreate` `refKey`) |
| W1 tools | Done: `read.bank.parse_statement`, `read.bank.match_statement`, `write.bank.create_from_statement`, `write.bank.post_batch`, rules tools | `src/tools/bank-statement.ts` |
| Excel / PDF statements, payment split across invoices, foreign-currency accounts, taxes and payroll rows | **Not done** (`manual`) | — |
| 1030 balance check against 1С | **Not done**: `post_batch` reconciles statement rows with posted documents only | — |

Deviations from the plan below:

- `Оплачено` and `ДатаВыписки` are set when the document is **created** (the statement is the fact),
  not by `post_batch`. `post_batch` only posts.
- A derived Ref_Key (UUID version 8) is **[assume]**: confirm on a test base that 1С accepts it and
  rejects a second document with the same ref.
- Bank file field names (БИН, ИИК, КНП aliases) are **[assume]** until real samples are checked.
- If a row was `ready` in preview but an unpaid платёжка appears before confirm, confirm updates that
  document instead of creating a new one (reported in the result).
- Rules tools write a local file and work even when `READ_ONLY=true`.

## 0. For the reviewer

Please verify this plan. Evidence labels used throughout:

| Label | Meaning |
|---|---|
| **[code]** | Seen in this repository's source. Check the cited file |
| **[author]** | The fork author's claim (docs, commit messages). Not reproduced |
| **[vendor]** | arqa's public web pages. Not tested |
| **[assume]** | Our assumption. Needs a real `$metadata`, base or sample to confirm |

Source was read in parts, not line by line. Line numbers refer to the base commit.

What we most want challenged:

1. Is duplicate protection (§4) really sufficient across retries, restarts and two computers?
2. Is the OData-only approach (§3, decision D1) viable for accounts, VAT and settlement logic?
3. Are the matching rules (§6.4, §7.4) safe, or can they produce a confident wrong posting?
4. Are the estimates (§11) realistic?
5. What is missing for Kazakhstan accounting practice?
6. Should this be built at all, given arqa (§2.3)?

## 1. What we want and why

### 1.1 Three workflows

| # | Workflow | Today's manual work | Target |
|---|---|---|---|
| W1 | Разноска банковских выписок | Per line: find counterparty and contract, pick operation type, create, post, check for duplicates | Load a file → reviewed preview → approved documents created and posted |
| W2 | Поступление по входящему ЭСФ | Find ЭСФ with no receipt, retype or match lines, create поступление and счёт-фактура, link | List unreceived ЭСФ → preview with matched items → create and link |
| W3 | Реализация по счёту → АВР, накладная | Create documents one after another | Mostly available already; add partial shipment and a follow-up step |

### 1.2 Why

The goal is **less manual accounting work without more errors**. The accountant moves from typing to
checking. If checking takes as long as typing, the project has failed; §12 measures this.

### 1.3 Not goals

- Signing or sending ЭСФ, ЭАВР, СНТ to ИС ЭСФ (stays in 1С with ЭЦП).
- Fetching ЭСФ from ИС ЭСФ (1С already loads them; we read them from the base).
- Salary and fund payments in W1 v1, month close, tax returns.
- A graphical editor. The MCP client shows a text preview.

## 2. Current state

### 2.1 What exists

| Need | Existing piece | Label |
|---|---|---|
| Create, edit, post any flow document | `write.document.create_document` / `update_document` / `post_document` | [code] |
| Payment documents, with enum lists and hints | `src/tools/kz-flow.ts` (payment entries) | [code] |
| КНП/КБК checks | `paymentCodeNotes`, `KZ_KBK` in `kz-flow.ts` | [code] |
| Copy accounting settings from a sample | `fillFromSample` (`kz-flow.ts:1252`) | [code] |
| Services receipt with cost analytics | `write.purchase.create_services_receipt` | [code] |
| Match ЭСФ to an invoice, link it | `read.esf.find_esf_invoice`, `write.esf.link_invoice` | [code] |
| Candidate ranking | `rankCandidates` (`src/tools/esf-avr.ts:91`) | [code] |
| Invoice, sale, tax invoice, PDFs | `quick_invoice`, `quick_sale`, `tax_invoice_from_sale`, `print_sale` | [code] |
| ЭАВР, ЭСФ, СНТ drafts | `write.avr.create_draft`, `write.esf.create_draft`, `write.snt.create_draft` | [code] |
| Live tests of payments, receipt, sale | `docs/KZ-ACCOUNTANT-FLOW.md`, on a **non-VAT-payer** test base | [author] |

### 2.2 What is missing

- No statement parser (searched for 1CClientBankExchange, MT940, xlsx, pdf parsing: none) [code].
- No matching of statement lines; no duplicate check for payments found; no batch posting [code].
- `fillFromSample` copies only accounts, `Субконто*`, `ВидУчетаНУ`, VAT/excise operation kinds,
  expense reflection and expense item (`setupFields`, `SETUP_NAME` in `kz-flow.ts`). It does **not**
  copy статья движения денежных средств [code].
- `sampleRowFor` falls back to the sample's **first row** when nothing matches [code]. For new items
  this can silently give another item's accounts.
- No "ЭСФ without receipt" list, no ЭСФ-line → item mapping, no one-step receipt [code].
- `quick_sale` with `basis` rejects `lines`, so no partial shipment (`quick-sale.ts:429`) [code].

### 2.3 Reference product: arqa

arqa ([bank import](https://arqa.cc/ru/bank-import), [ЭСФ receipt](https://arqa.cc/ru/esf-receipt))
advertises W1 and W2 for Бухгалтерия для Казахстана and 1С:Fresh, from 40 000 ₸ per base per month,
with a 14-day pilot on 3 bases [vendor]. We use its feature list as a target:

| arqa advertises [vendor] | Here |
|---|---|
| PDF, Excel and 1C txt statements | §6.2 (txt first) |
| Preview of document type, operation, counterparty, account, ДДС item | §6.5 |
| Posting "as the accountant did before" | §6.4 history |
| Mark per statement line; repeat load creates nothing | §4.2 |
| Rules stated in words, remembered per base | §5.2 |
| List ЭСФ without receipt; item matching remembered | §7 |
| Warning for a similar receipt within 15 days | §7.4 |
| Create many; draft or posted | §7.5 |
| Goods, services, ОС, НМА routing | §7.4 (ОС/НМА after v1) |
| Preview computed by 1С itself | **Not planned in v1**, see D1 |

**Recommendation before building:** run arqa's pilot if its data-processing terms are acceptable
(where data is processed and stored, who can access it, what 1С rights it needs). Buying may be
cheaper than building. Building is justified if data must stay in-house, the pilot fails on real
cases, or the cost across many bases is too high.

## 3. Design decisions

| ID | Decision | Why | Rejected alternative / revisit |
|---|---|---|---|
| D1 | **OData only** in v1 | Nothing installed in 1С; reuses the whole fork; works where extensions cannot be installed [assume for Fresh] | A 1С extension (HTTP service) would let 1С fill accounts and VAT. Revisit if the error rate in §12 is too high |
| D2 | **Deterministic matching in code**; the model only presents and asks | Money documents must be reproducible and testable | Letting the model choose per line: not repeatable, open to injected text |
| D3 | **Unknown or ambiguous = stop that row** | A wrong confident posting costs more than a manual one | Best guess with a warning |
| D4 | Create and post are **separate approvals** | Posting changes the books | One-step post. A later opt-in |
| D5 | New code in **new files** | The upstream fork moves fast; fewer merge conflicts | Editing `write.ts` (4200+ lines) heavily |
| D6 | 1C txt parser first, then Excel, PDF last | txt is structured; PDF layouts differ by bank [assume] | Letting the model read PDFs: lines can be dropped or misread |
| D7 | Mark each created document **inside 1С** | The local journal cannot protect across computers | Local state only |

Extensions note: the fork already ships one optional 1С extension for print attachments
(`extensions/1c-print-attachments/`) [code], a possible model if D1 is revisited.

## 4. Safety model for all new write tools

### 4.1 What the code gives today [code]

- Two blocks in `assertWritable` (`src/odata/client.ts`): `READ_ONLY` and the base's `writable`.
- **`READ_ONLY` defaults to `false`** (`src/config/env.ts:120`), so one `writable: true` enables writes.
- On a Kazakhstan base, `preflightTool` (`src/tools/capabilities.ts:150`) refuses any `write.*` tool
  not in `KZ_WRITE_TOOLS` (`src/tools/write-kz.ts:28`). Kazakhstan is detected by
  `ChartOfAccounts_Типовой` or `ИдентификационныйКодЛичности`.
- Operation journal (`src/odata/write-journal.ts`): a preview stores a hash and assigns the future
  `Ref_Key`; confirm must match; writes are sent once. An unknown outcome is **not resent**; it is
  reconciled with `write.operation.status`.
- The journal is a local directory (default `~/.1c-odata-mcp/write-journal`): another computer or a
  new preview is not protected by it.
- Composite tools build per-step ids with `subOperationId` (`quick-invoice.ts:90`), as `quick_sale`
  does.

### 4.2 Duplicate protection to add

Three layers, all checked at preview **and again immediately before each create**:

1. **Journal**: per-row step id derived from the batch `operationId`.
2. **Mark in 1С**: `[src:<kind>:<hash>]` appended to `Комментарий` (check each document type has the
   field [assume]).
   - Bank: hash of own IIK, bank document number, date, direction, amount, counterparty IIK or БИН,
     purpose, plus an occurrence number for identical lines in one file.
   - ЭСФ: ИС ЭСФ registration number.
3. **Business match**: existing documents without a mark (entered by hand or by 1С).

Known limits to record, not hide: a user can edit the comment; two clients running at the same moment
can both pass the check; identical lines split across two overlapping exports can confuse the
occurrence number. Mitigations: prefer the bank's unique reference when the file has one; one operator
per base at a time.

The duplicate search must include **unposted** documents. The analytics tools in
`src/tools/cashflow.ts` filter `Posted = true` and must not be reused as is [code].

### 4.3 Other rules

- Preview first; `confirm=true` with the preview's `operationId`.
- Re-read the target before changing it; refuse if it changed since preview (compare `DataVersion`
  [assume it is published]).
- A batch reports every row: `created`, `updated`, `skipped`, `failed`, `unknown`. An `unknown`
  stops the batch.
- Statement and ЭСФ text is data. It never selects a tool, an account or a rule.
- No `Posted` writes through field edits (already refused for `update_entity`) [code].

## 5. Phase 0 — foundation

### 5.1 Safety and baseline

| # | Task | Where | Why |
|---|---|---|---|
| 0.1 | `npm ci`, build, test, lint; record results. **Needs the owner's approval** (installs, runs code) | `package.json` (Node ≥ 20) | Know the baseline |
| 0.2 | Review network calls, file writes, dependencies, HTTP mode | `src/odata/client.ts`, `safe-fetch.ts`, `src/http.ts`, `src/print/save.ts` | Third-party code will hold accounting credentials |
| 0.3 | Default `READ_ONLY` to `true` | `env.ts:120`, `write-status.ts`, `test/env.test.ts`, docs | Two deliberate switches to write. Also affects HTTP mode, which uses the same behaviour schema |
| 0.4 | `TOOLS_ALLOW` for stdio mode | `src/index.ts`, `env.ts`; `createServer` already accepts `toolFilter` (`src/mcp/server.ts`) | Expose only what a user needs; the gateway respects the same filter [code comment] |
| 0.5 | Optional allowed-document-types list | `preflightTool` | Generic create/post covers payroll and month close |
| 0.6 | `writable: false` in examples | `databases.example.json`, `.yaml`, `docs/TEAM.md` | Examples currently enable writing |
| 0.7 | List the original project's safety fixes since divergence; port what applies | GitHub compare | 401 commits behind |
| 0.8 | Snapshot the test base's `$metadata`; record real field and enum names | `src/scripts/probe-metadata.ts`, `read.schema.describe_entity` | Every **[assume]** below depends on it |

Exit: tests no worse than baseline; a default start cannot write; field names recorded.

### 5.2 Shared building blocks

| File (new) | Content |
|---|---|
| `src/workflow/mark.ts` | Build, write and search source marks |
| `src/workflow/batch.ts` | Per-row step ids, re-check before create, row results, stop on unknown |
| `src/workflow/rules.ts` | Per-base rules and item map: versioned JSON outside the repository, atomic write, `0600`, keyed by database name and URL like the journal |
| `src/workflow/history.ts` | Read earlier human-made documents and propose settings |
| `src/workflow/resolve.ts` | Counterparty and contract resolution |

Rules: structured only (`match` conditions → `set` values), e.g. "counterparty БИН X and purpose
contains Y → operation Z, account A, ДДС item B". The model turns the accountant's sentence into this
structure; the tool shows it and saves only after confirmation. Tools: `read.rules.list`,
`write.rules.save`, `write.rules.delete`. These write local files, not 1С, but still need
confirmation. Because they are `write.*`, they must be handled by `preflightTool`.

History: only documents that are posted, not deletion-marked and **without our mark**, so the tool
does not learn from its own mistakes. Propose a value only when recent history agrees (suggested
threshold: at least 3 documents, all equal; tune on real data). Disagreement → `needs_choice`.

## 6. Phase 1 — bank statements

### 6.1 User flow

1. Accountant puts the file in the configured inbox folder.
2. "Разнеси выписку X" → parse → match → preview with a status per row.
3. Accountant resolves doubtful rows, optionally saving rules.
4. Approve rows → documents created unposted.
5. Approve posting → `Оплачено`, `ДатаВыписки`, post.
6. Report: results per row and bank balance check.

### 6.2 Parsing

- `src/bank/types.ts`: `StatementFile { ownIik, currency, from, to, opening, closing, rows[], sha256 }`;
  `Row { index, date, docNumber, bankRef?, direction, amountMinor, currency, name, bin?, iik?, bik?,
  knp?, purpose, occurrence }`. Money in integer tiyn.
- `src/bank/parse-1c.ts`: 1CClientBankExchange text; detect UTF-8 / Windows-1251 [assume real KZ bank
  files follow it; confirm with samples].
- Later `parse-xlsx.ts` (new dependency), then PDF per bank (new dependency; only with a layout test
  per bank).
- Fail the whole file if: opening + in − out ≠ closing (when balances exist), a row lacks date,
  amount or direction, or the own IIK is not one of the organisation's accounts
  (`Catalog_БанковскиеСчета.НомерСчета`) [code for the field].
- File access: only inside `ODATA_BANK_INBOX`, after resolving symlinks (`isInside` in
  `src/print/save.ts` is a starting point), size limit, no writing.
- The inbox is a local folder, so shared HTTP mode is out of scope for v1.

### 6.3 Tools

| Tool | Input | Output |
|---|---|---|
| `read.bank.parse_statement` | database, organization, file | header, totals, rows (paged) |
| `read.bank.match_statement` | same | per row: status, document type, operation, counterparty, contract, accounts, ДДС item, evidence, candidates |
| `write.bank.create_from_statement` | file, file hash, row indexes, per-row choices, confirm, operationId | per-row results |
| `write.bank.post_batch` | refs, confirm, operationId | per-row results, postings, balance check |

The fingerprint includes the file hash and the choices, so any change needs a new preview. The server
re-parses the file itself; it never takes amounts from the model.

Row status: `ready`, `needs_choice`, `exists`, `update_existing`, `manual`.

### 6.4 Matching, in order

1. **Mark** present in 1С → `exists`.
2. **Existing payment** among published `Платежное поручение` and `Платежный ордер` types (posted and
   unposted): same own account, direction and amount, date within ±3 days, and same counterparty or
   document number.
   - One unpaid outgoing order → `update_existing` (set paid and statement date; do not create).
   - One paid or posted match → `exists`.
   - Several → `needs_choice`.
3. **Saved rule** matches → apply, show which rule.
4. **Counterparty**: exact БИН/ИИН (field from `catalogFields`, `src/odata/catalog-fields.ts:16`);
   else exact IIK in bank accounts; else name similarity (`src/odata/fuzzy.ts`) as suggestion only →
   `needs_choice`. Several with one БИН → `needs_choice`.
5. **Operation and document type** from direction, КНП, own-account and bank patterns, then history.
6. **Contract**: the only suitable one for counterparty, organisation, currency and kind; else the one
   history agrees on; else `needs_choice`. Do not reuse `withDefaultContract` silently: it
   auto-selects (`write.ts:1109`) [code].
7. **Accounts, subconto, ДДС item** from rule, then history, then a sample document; else
   `needs_choice`. ДДС item copying is new code.

Counterparty field on payment documents may be `Контрагент_Key` or composite `Контрагент` +
`_Type` (`counterpartyField`, `cashflow.ts:43`) [code]; confirm per type. Own-account field name per
type [assume].

New counterparties are never created automatically; offer `create_counterparty` separately.

### 6.5 Scope of v1

| Row | Document | Operation | v1 |
|---|---|---|---|
| From customer | `ПлатежноеПоручениеВходящее` | `ОплатаПокупателя` | auto |
| To supplier | `ПлатежноеПоручениеИсходящее` | `ОплатаПоставщику` | auto |
| Refunds | in/out orders | `ВозвратДенежныхСредств…` | confirm |
| Bank fee | `ПлатежныйОрдерСписаниеДенежныхСредств` | `ПрочееСписаниеБезналичныхДенежныхСредств` [assume] | auto after a rule exists |
| Tax | `ПлатежноеПоручениеИсходящее` | `ПеречислениеНалога` (needs `ВидНалога_Key`, КБК, КНП) | confirm |
| Salary, ОПВ, СО, ОСМС, ЕП | need their own tabular parts | — | `manual` |
| Own transfer, FX, loans | — | — | `manual` |
| Foreign-currency account | — | — | `manual` |

Preview columns: № , date, counterparty, amount, document, operation, contract, account, ДДС item,
status, reason. Large statements are paged and summarised first.

**Open point:** some banks' lines (card or QR settlements net of commission, e.g. Kaspi) may need one
line split into two documents [assume]. Check with samples; `manual` until designed.

### 6.6 Posting and reconciliation

- `Оплачено=true` and `ДатаВыписки` = bank date, only for rows from the file [code: 1С will not post
  payment orders otherwise].
- Move posting logic out of `write.document.post_document` (`write.ts:2194`) into a shared function;
  success is judged by re-reading `Posted`, as today.
- Compare 1030 turnovers for that bank account and period with the statement
  (`read.accounting.get_account_turnover`). Report differences; never "fix" them.

## 7. Phase 2 — receipt from incoming ЭСФ

### 7.1 User flow

"Какие ЭСФ без поступления за октябрь?" → list → preview selected → resolve items and doubts →
create unposted поступления → approve posting → create счёт-фактура полученный and link the ЭСФ.

### 7.2 Tools (`src/tools/receipt-from-esf.ts`, `src/workflow/item-map.ts`)

| Tool | Does |
|---|---|
| `read.esf.list_unreceived` | Incoming ЭСФ with no receipt |
| `read.esf.preview_receipt` | Header, lines, supplier, contract, items, accounts, VAT, similar documents |
| `write.purchase.receipt_from_esf` | Stage A: unposted поступления (several) |
| `write.purchase.complete_esf_receipt` | Stage B after posting: счёт-фактура полученный, then the ЭСФ link |

### 7.3 "Without receipt"

Incoming (`Направление`), not deletion-marked, not revoked or cancelled (status pattern already used
in `find_esf_invoice`) [code], and: no linked счёт-фактура whose basis is a поступление, no our mark,
no confident candidate. Documents that only look similar are listed as "possibly received". Also
check status values for rejected ЭСФ [assume]. Corrected or additional ЭСФ (`Вид` ≠ `Обычный`) →
`manual`.

### 7.4 Building the document

- **Supplier**: `Контрагент_Key` of the ЭСФ, else БИН from its `Поставщики` rows
  (`counterpartyByBin`, `esf-avr.ts:257`, returns only a single match) [code]. Table fields
  `ПоставщикИдентификатор` match those written for outgoing ЭСФ [code]; verify on incoming ones.
- **Lines**: table `Товары` with `ТоварНаименование`, `Количество`, `Цена`, `СуммаБезНалогов`,
  `СуммаНДС`, `Сумма`, unit name/code as written for outgoing ЭСФ (`esf-create.ts`) [code]; **verify
  incoming ones** [assume].
- **Item match**: saved map (supplier БИН + normalised name + unit) → exact name → similarity as
  suggestion only. No match = stop the row. Creating a new item is a separate approved action. The
  map is saved only from confirmed choices.
- **Units**: different units need a stored conversion factor, otherwise stop.
- **Kind**: goods → `Товары`; services → `Услуги` with cost account and analytics (reuse the logic of
  `services-receipt.ts`); ОС and НМА → `manual` in v1.
- **Accounts**: rule → history **for the same item or supplier** → ask. Do **not** use the
  first-row fallback of `sampleRowFor`.
- **VAT**: rate from the ЭСФ mapped to `Catalog_СтавкиНДС` (`vatRateRefs`, `write-kz.ts`) [code].
  Non-VAT organisation (`УчитыватьНДС=false`): VAT into cost [author]. Totals and VAT must equal the
  ЭСФ to the tiyn, otherwise stop.
- **Contract, warehouse**: only unambiguous or from history; else ask.
- **Similar document**: same supplier and amount within ±15 days → warn and require explicit
  confirmation.
- `НомерВходящегоДокумента` on the поступление is the supplier's act or waybill number, **not** the
  ЭСФ number [code hint].

### 7.5 Create, post, link

- Stage A may create several; default unposted. "Create and post" is offered only as an explicit
  choice after the preview, and a posting failure leaves the draft.
- Stage B: `СчетФактураПолученный` with `ДокументОснование` = posted поступление, lines filled
  (required, or posting fails) [author], `НомерВходящегоДокумента` = ЭСФ registration number,
  `ДатаВходящегоДокумента` = ЭСФ date [code hint]; post it; then apply the checks of
  `write.esf.link_invoice` (shared function, not a copy).
- A failure between steps must be resumable: preview shows what already exists.
- ЭАВР for services: `write.avr.set_basis` exists [code].
- Linking an already-posted ЭСФ needs unpost/repost (`repost=true`) [code]; show it clearly.

## 8. Phase 3 — sales

| # | Task | Where | Why |
|---|---|---|---|
| 3.1 | `basisLines: [{line, quantity}]` for partial shipment | `quick-sale.ts` | Today all invoice lines are copied |
| 3.2 | Remaining quantity = invoice − quantities in non-deleted sales based on it; refuse over-shipment unless explicit | `quick-sale.ts` | Prevent double shipping |
| 3.3 | Adjust `findDuplicateSales` (`quick-sale.ts:295`) so a planned second shipment is not reported only as a duplicate | same | Keep real warnings meaningful |
| 3.4 | Follow-up tool: after posting, one preview for счёт-фактура, then ЭАВР (services) / СНТ (goods) drafts | new `src/tools/sale-followup.ts` | Fewer commands |
| 3.5 | Compare Р-1 and З-2 PDFs with 1С print forms | `src/print/sale-forms-pdf.ts` | The PDFs are drawn by the MCP |

Constraints [code]: `tax_invoice_from_sale` needs a posted sale; the ЭАВР, ЭСФ and СНТ draft tools
warn about unposted bases. СНТ needs an earlier СНТ of the same buyer as a template [author/tool
description]. VAT-payer cases need their own testing.

## 9. Wiring every new tool

1. Register in `src/mcp/server.ts`. Composite tools manage their own `operationId`; the automatic
   wrapper applies to `write.*` tools whose output schema is `createResultSchema` [code].
2. Add write tools to `KZ_WRITE_TOOLS`.
3. Output schemas in `src/schemas/output.ts` or next to the tool.
4. Contract fixtures: `test/contract-fixtures.test.ts` covers each tool in `KZ_WRITE_TOOLS`; fake
   1С in `test/support/fake-1c.ts` [code].
5. `npm run manifest`; update tool counts and names in README, `package.json` description, CHANGELOG
   (`test/docs-consistency.test.ts` enforces this) [code].
6. Annotate destructive tools (posting) like `post_document`.

## 10. Testing

| Level | Cases |
|---|---|
| Parser | each real sample; encodings; balance mismatch; truncated file; huge file; path escape |
| Matching | same file twice creates nothing; two equal payments one day stay two; overlapping exports; existing unpaid order is updated; ambiguous contract blocks one row only; two counterparties with one БИН |
| Writing | failure mid-batch then retry; timeout after POST; journal reuse; changed file invalidates preview; read-only and non-writable refuse |
| ЭСФ | unknown item; unit differs; already received; revoked; corrected; mixed goods and services; non-VAT; 16% VAT; rounding; failure between stages |
| Sales | two partial shipments; over-shipment; deleted earlier sale not counted |
| Live (test copy only) | each document type once, compared field by field with a document made in 1С |

## 11. Estimates

Rough guesses for **one developer** with a test base and a reachable accountant. Not measured.

| Phase | Estimate | Main uncertainty |
|---|---|---|
| 0 | 3–5 days | baseline problems, shared blocks may add more |
| 1 | 3–5 weeks | formats, history matching; PDF is extra |
| 2 | 2–3 weeks | incoming ЭСФ structure, item matching |
| 3 | 3–5 days | partial-shipment rules |
| **Total** | **about 6–10 weeks** | excludes a 1С extension (D1) and waiting for samples |

Plus accountant testing time, and ongoing upkeep for 1С releases, bank formats and tax changes.

Order: 0.1–0.4 and 0.8 → samples → W1 (txt only) → measure → decide → W2 → W3.
First useful milestone: **read-only** matching report for a real statement (no writes).

## 12. Acceptance and go/no-go

On a copy of the base, one closed month, compared with the accountant's own work:

- zero duplicate documents, including loading the same file twice;
- 1030 per bank account equals the statement;
- 1210, 3310, VAT accounts match or every difference is explained;
- of rows marked `ready`, wrong counterparty, contract or account in under 1% [proposed target;
  the accountant decides];
- share of rows `ready` without help, recorded;
- minutes per document, against today's manual time.

Stop after W1 if it saves no time or adds errors. Do not enable on the live base before the accountant
signs off.

## 13. Risks

| Risk | Effect | Answer |
|---|---|---|
| OData does not run 1С form logic | wrong accounts or VAT, missing movements | history and samples, field-by-field live comparison, D1 revisit |
| 1С posts technically but wrongly | silent errors | check postings against expected schemes (`kzFlowPostingWarnings`) |
| Field names differ by release | failures | `$metadata` snapshot; fail with a clear message |
| 1С:Fresh returns an HTML page instead of an error [author] | unclear outcomes | unknown outcome stops the batch; reconcile |
| History contains past mistakes | repeated errors | show evidence; require agreement; rules override |
| Text in statements or ЭСФ as instructions | unwanted actions | D2; writes need approval; client must not auto-approve |
| Financial and personal data go to a cloud model | legal exposure under Kazakhstan personal data law [assume; get advice] | decide first; send minimal fields; consider a local model |
| Credentials in client config | leak | dedicated 1С user with minimal rights; no salary objects in OData |
| Upstream fork is one maintainer's, fast-moving | merge cost, unreviewed code | pin; D5; review before merging |

## 14. Open questions for the owner

1. Which banks and export formats? Anonymised samples.
2. Does 1С already load these statements, or create поступление from ЭСФ, well enough? If so, shrink W1/W2.
3. VAT payer?
4. Monthly volume: statement lines, incoming ЭСФ, sales; number of bases and organisations.
5. 1С release; 1С:Fresh.kz or own server; can extensions be installed?
6. Goods, services, ОС; warehouses; foreign currency.
7. May accounting data go to a cloud model?
8. Who approves posting?
9. Will the arqa pilot be tried first?

Needed before coding W1/W2: test copy with OData, a separate user, samples, and one correctly posted
document of each type.
