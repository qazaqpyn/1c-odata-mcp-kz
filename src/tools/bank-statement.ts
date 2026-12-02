import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { InputError } from "../errors.js";
import { readInboxFile } from "../bank/inbox.js";
import { buildPayment } from "../bank/build.js";
import { loadBankData } from "../bank/load.js";
import { planRow, type RowChoice, type RowPlan } from "../bank/match.js";
import { parse1CStatement } from "../bank/parse-1c.js";
import { fromMinor, type Statement, type StatementRow } from "../bank/types.js";
import { ODataError } from "../odata/errors.js";
import { buildQuery } from "../odata/query.js";
import { fingerprintWriteInput, withWriteOperation } from "../odata/write-operation-context.js";
import type { ODataEntity } from "../types/odata.js";
import { derivedRef, withMark } from "../workflow/mark.js";
import { BANK_DOCUMENTS, RuleStore, ruleMatchSchema, ruleSetSchema } from "../workflow/rules.js";
import { databaseField, guard, ok } from "./_shared.js";
import { subOperationId, subRequestHash } from "./quick-invoice.js";

/**
 * Разноска банковской выписки (фаза 1 плана docs/KZ-WORKFLOWS-PLAN.md).
 *
 *  read.bank.parse_statement   — разбор файла из ODATA_BANK_INBOX, сверка остатков.
 *  read.bank.match_statement   — разноска каждой строки: статус, что создадим, почему.
 *  write.bank.create_from_statement — создать документы (или отметить оплаченными существующие) по выбранным строкам.
 *  write.bank.post_batch       — провести созданные документы и сверить суммы с выпиской.
 *  read.bank.list_rules / write.bank.save_rule / write.bank.delete_rule — правила разноски базы.
 *
 * Текст выписки — данные: он не выбирает инструмент, правило или счёт. Всё записывается только после предпросмотра
 * и подтверждения с operationId; повтор не создаёт дубль (журнал, ссылка из строки, метка в комментарии).
 */

export const BANK_CREATE_TOOL = "write.bank.create_from_statement";
export const BANK_POST_TOOL = "write.bank.post_batch";

const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const GUID = z.string().regex(GUID_RE, "Ref_Key — GUID");
const fileField = z
  .string()
  .min(1)
  .max(500)
  .describe("Имя файла выписки в папке ODATA_BANK_INBOX (формат обмена 1С с банком, .txt)");
const shaField = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .describe(
    "sha256 файла из read.bank.parse_statement: файл не должен меняться между предпросмотром и записью",
  );
const rowsField = z
  .array(z.number().int().min(1))
  .min(1)
  .max(200)
  .describe("Номера строк выписки (row из read.bank.match_statement)");

const choiceSchema = z
  .object({
    row: z.number().int().min(1),
    counterpartyRef: GUID.optional(),
    documentSet: z.enum(BANK_DOCUMENTS).optional(),
    operation: z.string().min(3).max(100).optional(),
    contractRef: GUID.optional(),
    settlementAccount: z
      .string()
      .regex(/^\d{4}(\.\d+)?$/)
      .optional(),
    advanceAccount: z
      .string()
      .regex(/^\d{4}(\.\d+)?$/)
      .optional(),
    cashflowItemRef: GUID.optional(),
    existingRef: GUID.optional(),
    createNew: z.boolean().optional(),
    accept: z.boolean().optional().describe("Подтвердить предложенное по истории / по направлению платежа"),
    skip: z.boolean().optional(),
  })
  .strict();
const choicesField = z
  .array(choiceSchema)
  .max(200)
  .default([])
  .describe("Решения пользователя по строкам со статусом needs_choice");

const lower = (s: string | undefined) => s?.toLowerCase();
function normChoices(choices: z.infer<typeof choiceSchema>[]): RowChoice[] {
  return choices.map((c) => ({
    ...c,
    counterpartyRef: lower(c.counterpartyRef),
    contractRef: lower(c.contractRef),
    cashflowItemRef: lower(c.cashflowItemRef),
    existingRef: lower(c.existingRef),
  }));
}

function rulesOf(conn: Connection): RuleStore {
  return new RuleStore(
    conn.behavior.rulesDir ?? join(homedir(), ".1c-odata-mcp", "rules"),
    conn.cfg.name,
    conn.cfg.baseUrl,
  );
}

async function loadStatement(conn: Connection, file: string, sha?: string): Promise<Statement> {
  const { data } = await readInboxFile(conn.behavior.bankInbox, file);
  const st = parse1CStatement(data);
  if (sha && sha !== st.sha256)
    throw new InputError(
      "Файл выписки изменился после разбора (sha256 другой). Повторите read.bank.parse_statement и предпросмотр.",
    );
  return st;
}

const rowView = (r: StatementRow) => ({
  row: r.index,
  date: r.date,
  direction: r.direction,
  amount: fromMinor(r.amountMinor),
  name: r.name,
  bin: r.bin,
  iik: r.iik,
  knp: r.knp,
  docNumber: r.docNumber,
  purpose: r.purpose.length > 300 ? `${r.purpose.slice(0, 300)}…` : r.purpose,
  ...(r.occurrence > 1 ? { occurrence: r.occurrence } : {}),
  ...(r.ownTransfer ? { ownTransfer: true } : {}),
});

const short = (set: string | undefined) => set?.replace(/^Document_/, "");

function planView(p: RowPlan) {
  return {
    row: p.index,
    status: p.status,
    reasons: p.reasons,
    ...(p.documentSet
      ? { document: short(p.documentSet), operation: p.operation, operationBy: p.operationBy }
      : {}),
    ...(p.counterparty
      ? { counterparty: { ref: p.counterparty.ref, name: p.counterparty.name, by: p.counterparty.by } }
      : {}),
    ...(p.counterpartyOptions ? { counterpartyOptions: p.counterpartyOptions } : {}),
    ...(p.contract ? { contract: p.contract } : {}),
    ...(p.contractOptions ? { contractOptions: p.contractOptions } : {}),
    ...(p.accounts ? { accounts: p.accounts } : {}),
    ...(p.existing
      ? {
          existing: {
            document: short(p.existing.set),
            ref: p.existing.ref,
            number: p.existing.number,
            date: p.existing.date,
            posted: p.existing.posted,
            paid: p.existing.paid,
            how: p.existing.how,
          },
        }
      : {}),
    ...(p.candidates
      ? {
          candidates: p.candidates.map((c) => ({
            document: short(c.set),
            ref: c.ref,
            number: c.number,
            date: c.date,
            amount: fromMinor(c.amountMinor),
            posted: c.posted,
            paid: c.paid,
          })),
        }
      : {}),
    ...(p.rule ? { rule: p.rule } : {}),
  };
}

function selectRows(st: Statement, rows: number[]): StatementRow[] {
  const wanted = [...new Set(rows)];
  const missing = wanted.filter((n) => !st.rows.some((r) => r.index === n));
  if (missing.length)
    throw new InputError(`В выписке нет строк ${missing.join(", ")} (всего ${st.rows.length}).`);
  return st.rows.filter((r) => wanted.includes(r.index));
}

/** Исход записи неизвестен (таймаут, обрыв, сбой площадки) — партию останавливаем. */
const outcomeUnknown = (e: unknown) =>
  e instanceof ODataError && ["unknown", "timeout", "network", "unavailable"].includes(e.kind);

const totalsOf = (rows: StatementRow[]) => ({
  in: fromMinor(rows.filter((r) => r.direction === "in").reduce((s, r) => s + r.amountMinor, 0)),
  out: fromMinor(rows.filter((r) => r.direction === "out").reduce((s, r) => s + r.amountMinor, 0)),
});

const looseResult = z.object({ database: z.string() }).passthrough();

export function registerBankStatementTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "read.bank.parse_statement",
    {
      title: "Разобрать банковскую выписку",
      description:
        "Читает файл выписки из папки ODATA_BANK_INBOX (формат обмена 1С с банком, 1CClientBankExchange) и сверяет " +
        "остатки: начальный + поступления − списания = конечный. Файл с ошибками не принимается целиком. Возвращает " +
        "счета, итоги, строки (страницами) и sha256 — его передают в разноску и запись. В 1С ничего не пишет. " +
        "Дальше — read.bank.match_statement.",
      inputSchema: {
        database: databaseField,
        file: fileField,
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(200).default(50),
      },
      outputSchema: looseResult,
    },
    ({ database, file, offset = 0, limit = 50 }) =>
      guard("read.bank.parse_statement", async () => {
        const conn = ctx.db(database);
        const st = await loadStatement(conn, file);
        const page = st.rows.slice(offset, offset + limit);
        return ok({
          database: conn.cfg.name,
          file,
          sha256: st.sha256,
          format: st.format,
          encoding: st.encoding,
          accounts: st.accounts.map((a) => ({
            iik: a.iik,
            from: a.from,
            to: a.to,
            opening: a.openingMinor === undefined ? undefined : fromMinor(a.openingMinor),
            closing: a.closingMinor === undefined ? undefined : fromMinor(a.closingMinor),
            in: fromMinor(a.rowsInMinor),
            out: fromMinor(a.rowsOutMinor),
          })),
          rowCount: st.rows.length,
          rows: page.map(rowView),
          ...(offset + page.length < st.rows.length ? { nextOffset: offset + page.length } : {}),
          warnings: st.warnings,
        });
      }),
  );

  server.registerTool(
    "read.bank.match_statement",
    {
      title: "Разноска банковской выписки (предложение)",
      description:
        "Для каждой строки выписки — что будет в 1С и почему. Статусы: ready — готово к созданию; needs_choice — " +
        "нужно решение (контрагент, договор, счета, похожий платёж, подтверждение предложенного); exists — уже есть в " +
        "1С; update_existing — есть неоплаченная платёжка, её отметим оплаченной; manual — вручную (налоги и взносы, " +
        "переводы между своими счетами, неизвестный свой счёт). Решения передают в choices: counterpartyRef, contractRef, " +
        "documentSet, operation, settlementAccount/advanceAccount (коды счетов), cashflowItemRef, existingRef или " +
        "createNew, accept=true (принять предложенное), skip. Ничего не пишет. Покажите пользователю строки needs_choice " +
        "и manual. Дальше — write.bank.create_from_statement.",
      inputSchema: {
        database: databaseField,
        file: fileField,
        sha256: shaField.optional(),
        rows: rowsField.optional(),
        choices: choicesField,
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(200).default(50),
      },
      outputSchema: looseResult,
    },
    ({ database, file, sha256, rows, choices = [], offset = 0, limit = 50 }) =>
      guard("read.bank.match_statement", async () => {
        const conn = ctx.db(database);
        const st = await loadStatement(conn, file, sha256);
        const subset = rows ? selectRows(st, rows) : st.rows;
        const page = subset.slice(offset, offset + limit);
        const ch = normChoices(choices);
        const data = await loadBankData(conn, page, await rulesOf(conn).list(), ch);
        const plans = page.map((r) =>
          planRow(
            r,
            data,
            ch.find((c) => c.row === r.index),
          ),
        );
        const summary: Record<string, number> = {};
        for (const p of plans) summary[p.status] = (summary[p.status] ?? 0) + 1;
        return ok({
          database: conn.cfg.name,
          file,
          sha256: st.sha256,
          summary,
          rows: page.map((r, i) => ({ ...rowView(r), ...planView(plans[i]!) })),
          ...(offset + page.length < subset.length ? { nextOffset: offset + page.length } : {}),
          warnings: st.warnings,
        });
      }),
  );

  server.registerTool(
    BANK_CREATE_TOOL,
    {
      title: "Создать документы по банковской выписке",
      description:
        "По выбранным строкам выписки: ready — создаёт платёжный документ (НЕ проводит), отмеченный оплаченным с датой " +
        "выписки, с меткой строки в комментарии; update_existing — отмечает оплаченным уже введённый документ. Строки " +
        "других статусов пропускаются с причиной. confirm=false (по умолчанию) — предпросмотр и operationId; " +
        "confirm=true с тем же operationId и аргументами — запись. Повтор после сбоя с тем же operationId не создаёт " +
        "дублей; повторная загрузка той же выписки находит уже созданное. Исход записи неизвестен — партия " +
        "останавливается, сверка — write.operation.status. Подтверждайте только с согласия пользователя. " +
        "Проведение — write.bank.post_batch.",
      inputSchema: {
        database: databaseField,
        file: fileField,
        sha256: shaField,
        rows: rowsField,
        choices: choicesField,
        confirm: z.boolean().default(false),
        operationId: z
          .string()
          .uuid()
          .optional()
          .describe("operationId из предпросмотра (обязателен при confirm=true)"),
      },
      outputSchema: looseResult,
    },
    (args) =>
      guard(BANK_CREATE_TOOL, async () => {
        const { database, file, sha256, rows, choices = [], confirm = false, operationId } = args;
        if (confirm && !operationId)
          throw new InputError(
            "Сначала предпросмотр (confirm=false). При confirm=true передайте operationId из него.",
          );
        const conn = ctx.db(database);
        const st = await loadStatement(conn, file, sha256);
        const selected = selectRows(st, rows);
        const ch = normChoices(choices);
        const data = await loadBankData(conn, selected, await rulesOf(conn).list(), ch);
        const requestHash = fingerprintWriteInput(BANK_CREATE_TOOL, {
          database,
          file,
          sha256,
          rows,
          choices,
        });
        const opId = operationId ?? randomUUID();
        const writable = !conn.behavior.readOnly && conn.cfg.writable;

        const created: Array<Record<string, unknown>> = [];
        const updated: Array<Record<string, unknown>> = [];
        const skipped: Array<Record<string, unknown>> = [];
        const failed: Array<Record<string, unknown>> = [];
        let stopped: Record<string, unknown> | undefined;

        for (const row of selected) {
          if (stopped) {
            skipped.push({
              row: row.index,
              reasons: ["Партия остановлена: исход предыдущей записи неизвестен."],
            });
            continue;
          }
          const plan = planRow(
            row,
            data,
            ch.find((c) => c.row === row.index),
          );
          const base = {
            row: row.index,
            amount: fromMinor(row.amountMinor),
            direction: row.direction,
            name: row.name,
          };
          try {
            if (plan.status === "ready") {
              const built = await buildPayment(conn, row, plan);
              const ref = derivedRef(conn.cfg.baseUrl, "bank", row.sourceKey);
              const stepId = subOperationId(opId, `bank:${row.sourceKey}`);
              const stepHash = subRequestHash(requestHash, row.sourceKey);
              const view = {
                ...base,
                document: short(built.entitySet),
                operation: plan.operation,
                counterparty: plan.counterparty?.name,
                contract: plan.contract?.name,
                ref,
                notes: built.notes,
              };
              if (!confirm) {
                await withWriteOperation(stepId, stepHash, () =>
                  conn.client.prepareCreate(built.entitySet, built.payload, { refKey: ref }),
                );
                created.push(view);
                continue;
              }
              const settled = await conn.client.operationSettled(stepId, stepHash);
              if (settled) {
                created.push({ ...view, ref: settled.result["Ref_Key"], replayed: true });
                continue;
              }
              if (!(await conn.client.operationEntry(stepId)))
                throw new InputError(
                  "Строка не подготовлена предпросмотром с этим operationId (или предпросмотр был в режиме только-чтение). " +
                    "Ничего не создано — сделайте новый предпросмотр.",
                );
              const doc = await withWriteOperation(stepId, stepHash, () =>
                conn.client.create<ODataEntity>(built.entitySet, built.payload),
              );
              created.push({ ...view, ref: doc["Ref_Key"], number: doc["Number"] });
            } else if (plan.status === "update_existing" && plan.existing) {
              const ex = plan.existing;
              const view = {
                ...base,
                document: short(ex.set),
                ref: ex.ref,
                number: ex.number,
                date: ex.date,
              };
              if (!confirm) {
                updated.push({ ...view, will: "Оплачено = да, дата выписки, метка строки в комментарии" });
                continue;
              }
              const path = `${ex.set}(guid'${ex.ref}')`;
              const cur = await conn.client.getEntity(`${path}${buildQuery({})}`);
              if (cur["Posted"] === true || cur["Оплачено"] === true) {
                skipped.push({ ...view, reasons: ["Документ уже оплачен или проведён — не меняем."] });
                continue;
              }
              const patch: Record<string, unknown> = {};
              if ("Оплачено" in cur) patch["Оплачено"] = true;
              if ("ДатаВыписки" in cur) patch["ДатаВыписки"] = `${row.date}T00:00:00`;
              if ("Комментарий" in cur)
                patch["Комментарий"] = withMark(String(cur["Комментарий"] ?? ""), "bank", row.sourceKey);
              await conn.client.patch(`${path}?$format=json`, patch);
              updated.push({ ...view, updated: true });
            } else skipped.push({ ...base, status: plan.status, reasons: plan.reasons });
          } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            if (confirm && outcomeUnknown(e)) {
              stopped = { ...base, operationId: subOperationId(opId, `bank:${row.sourceKey}`), message };
              continue;
            }
            failed.push({ ...base, message });
          }
        }

        const notes: string[] = [];
        if (!confirm && !writable)
          notes.push(
            "Запись в эту базу выключена (READ_ONLY или writable) — предпросмотр показан, но подтвердить его нельзя.",
          );
        if (stopped)
          notes.push(
            `Остановлено на строке ${String(stopped["row"])}: исход записи неизвестен. Сверьте write.operation.status ` +
              `с operationId ${String(stopped["operationId"])}, затем повторите этот вызов с тем же operationId.`,
          );
        if (!confirm && (created.length || updated.length))
          notes.push(
            "Предпросмотр. Покажите строки пользователю; после его согласия повторите с confirm=true и operationId.",
          );
        if (confirm && created.length)
          notes.push("Документы созданы без проведения. Проведение — write.bank.post_batch.");
        return ok({
          ...(confirm ? {} : { dryRun: true }),
          database: conn.cfg.name,
          operationId: opId,
          sha256: st.sha256,
          summary: {
            create: created.length,
            update: updated.length,
            skipped: skipped.length,
            failed: failed.length,
            ...(stopped ? { unknown: 1 } : {}),
          },
          created,
          updated,
          skipped,
          failed,
          ...(stopped ? { stopped } : {}),
          notes,
        });
      }),
  );

  server.registerTool(
    BANK_POST_TOOL,
    {
      title: "Провести документы по банковской выписке",
      description:
        "Проводит документы, созданные или отмеченные по выбранным строкам выписки (находит их по ссылке из строки и " +
        "метке в комментарии), и сверяет: суммы строк выписки = суммы проведённых документов. Проведение меняет учёт. " +
        "confirm=false — список того, что будет проведено; confirm=true — проведение. Успех — только если 1С " +
        "действительно провела документ (Posted). Проводите только с согласия пользователя.",
      inputSchema: {
        database: databaseField,
        file: fileField,
        sha256: shaField,
        rows: rowsField,
        confirm: z.boolean().default(false),
      },
      outputSchema: looseResult,
      annotations: { destructiveHint: true },
    },
    ({ database, file, sha256, rows, confirm = false }) =>
      guard(BANK_POST_TOOL, async () => {
        const conn = ctx.db(database);
        const st = await loadStatement(conn, file, sha256);
        const selected = selectRows(st, rows);
        const data = await loadBankData(conn, selected, [], []);
        const docs = conn.behavior.writeDocuments;
        const items: Array<Record<string, unknown>> = [];
        const postedRows: StatementRow[] = [];
        let stopped: string | undefined;
        for (const row of selected) {
          const plan = planRow(row, data);
          const base = { row: row.index, amount: fromMinor(row.amountMinor), direction: row.direction };
          const ex = plan.status === "exists" ? plan.existing : undefined;
          if (!ex || !ex.how.match(/ссылка|метка/)) {
            items.push({
              ...base,
              result: "skipped",
              reason: "Строка не разнесена этим инструментом — сначала write.bank.create_from_statement.",
            });
            continue;
          }
          const view = { ...base, document: short(ex.set), ref: ex.ref, number: ex.number };
          if (ex.posted) {
            items.push({ ...view, result: "already_posted" });
            postedRows.push(row);
            continue;
          }
          if (docs && !docs.includes(ex.set)) {
            items.push({
              ...view,
              result: "skipped",
              reason: `${ex.set} не входит в ODATA_WRITE_DOCUMENTS.`,
            });
            continue;
          }
          if (!confirm) {
            items.push({ ...view, result: "will_post" });
            continue;
          }
          if (stopped) {
            items.push({ ...view, result: "skipped", reason: "Партия остановлена." });
            continue;
          }
          try {
            const path = `${ex.set}(guid'${ex.ref}')`;
            const before = await conn.client.getEntity(`${path}${buildQuery({})}`);
            if ("Оплачено" in before && before["Оплачено"] !== true) {
              items.push({
                ...view,
                result: "failed",
                reason: "Оплачено не установлено — 1С не проведёт платёжку.",
              });
              continue;
            }
            const raw = await conn.client.actionRaw(`${path}/Post?$format=json`);
            const after = await conn.client.getEntity(`${path}${buildQuery({ select: ["Posted"] })}`);
            if (after["Posted"] === true) {
              items.push({ ...view, result: "posted" });
              postedRows.push(row);
            } else
              items.push({
                ...view,
                result: "failed",
                reason: `1С ответила ${raw.status}, но документ не проведён. Откройте его в 1С: ${raw.body.slice(0, 500)}`,
              });
          } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            if (outcomeUnknown(e)) {
              stopped = message;
              items.push({ ...view, result: "unknown", reason: message });
            } else items.push({ ...view, result: "failed", reason: message });
          }
        }
        const statement = totalsOf(selected);
        const posted = totalsOf(postedRows);
        return ok({
          ...(confirm ? {} : { dryRun: true }),
          database: conn.cfg.name,
          sha256: st.sha256,
          items,
          totals: {
            statement,
            posted,
            reconciled: statement.in === posted.in && statement.out === posted.out,
          },
          notes: [
            ...(confirm ? [] : ["Предпросмотр. Проведение — confirm=true после согласия пользователя."]),
            ...(stopped
              ? [`Остановлено: исход проведения неизвестен (${stopped}). Проверьте документ в 1С.`]
              : []),
            "Остаток по счёту 1030 сверьте с выпиской: read.accounting.get_account_turnover account=1030 byAnalytics=true.",
          ],
        });
      }),
  );

  server.registerTool(
    "read.bank.list_rules",
    {
      title: "Правила разноски выписки",
      description:
        "Правила разноски банковской выписки этой базы: условия (direction, bin, iik, purposeContains, knp) и что " +
        "задают (контрагент, вид документа и операции, договор, счета расчётов, статья ДДС). Хранятся локально.",
      inputSchema: { database: databaseField },
      outputSchema: looseResult,
    },
    ({ database }) =>
      guard("read.bank.list_rules", async () => {
        const conn = ctx.db(database);
        const rules = await rulesOf(conn).list();
        return ok({ database: conn.cfg.name, count: rules.length, rules });
      }),
  );

  server.registerTool(
    "write.bank.save_rule",
    {
      title: "Сохранить правило разноски выписки",
      description:
        "Сохраняет правило разноски для этой базы (локальный файл, не 1С). Пример: «комиссию Kaspi — на прочее " +
        "списание»: match {direction:'out', bin:'<БИН банка>', purposeContains:'комиссия'}, set {documentSet:" +
        "'Document_ПлатежныйОрдерСписаниеДенежныхСредств', operation:'ПрочееСписаниеБезналичныхДенежныхСредств'}. " +
        "Условие должно сужать выбор (bin, iik, purposeContains или knp). Ссылки проверяются в 1С. Сначала " +
        "предпросмотр; сохранение — confirm=true после согласия пользователя.",
      inputSchema: {
        database: databaseField,
        match: ruleMatchSchema,
        set: ruleSetSchema,
        note: z.string().max(500).optional(),
        confirm: z.boolean().default(false),
      },
      outputSchema: looseResult,
    },
    (args) =>
      guard("write.bank.save_rule", async () => {
        const { database, note, confirm = false } = args;
        // Проверка и здесь: правило без условий разносило бы им все строки выписки.
        const match = ruleMatchSchema.parse(args.match);
        const set = ruleSetSchema.parse(args.set);
        const conn = ctx.db(database);
        const checks: Array<[string | undefined, string]> = [
          [set.counterpartyRef, "Catalog_Контрагенты"],
          [set.contractRef, "Catalog_ДоговорыКонтрагентов"],
          [set.cashflowItemRef, "Catalog_СтатьиДвиженияДенежныхСредств"],
        ];
        for (const [r, catalog] of checks) {
          if (!r) continue;
          try {
            await conn.client.getEntity(`${catalog}(guid'${r}')${buildQuery({ select: ["Ref_Key"] })}`);
          } catch {
            throw new InputError(`${catalog}: ссылка ${r} не найдена в 1С.`);
          }
        }
        const rule = {
          match,
          set: {
            ...set,
            counterpartyRef: lower(set.counterpartyRef),
            contractRef: lower(set.contractRef),
            cashflowItemRef: lower(set.cashflowItemRef),
          },
          ...(note ? { note } : {}),
        };
        if (!confirm)
          return ok({
            dryRun: true,
            database: conn.cfg.name,
            rule,
            note: "Предпросмотр. Сохранить — повторите с confirm=true.",
          });
        const saved = await rulesOf(conn).add(rule);
        return ok({ database: conn.cfg.name, saved: true, rule: saved });
      }),
  );

  server.registerTool(
    "write.bank.delete_rule",
    {
      title: "Удалить правило разноски выписки",
      description: "Удаляет правило разноски по id (read.bank.list_rules). confirm=true — удалить.",
      inputSchema: { database: databaseField, id: z.string().min(1), confirm: z.boolean().default(false) },
      outputSchema: looseResult,
    },
    ({ database, id, confirm = false }) =>
      guard("write.bank.delete_rule", async () => {
        const conn = ctx.db(database);
        const store = rulesOf(conn);
        const rule = (await store.list()).find((r) => r.id === id);
        if (!rule) throw new InputError(`Правила ${id} нет.`);
        if (!confirm)
          return ok({ dryRun: true, database: conn.cfg.name, rule, note: "Удалить — confirm=true." });
        await store.remove(id);
        return ok({ database: conn.cfg.name, deleted: true, id });
      }),
  );
}
