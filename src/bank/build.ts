import type { Connection } from "../context.js";
import { InputError } from "../errors.js";
import { buildQuery } from "../odata/query.js";
import { setupFields } from "../tools/kz-flow.js";
import { prepareDocument, type Scalar } from "../tools/write-documents.js";
import type { ODataEntity } from "../types/odata.js";
import { withMark } from "../workflow/mark.js";
import { docFields, type DocFields } from "./load.js";
import type { RowPlan } from "./match.js";
import type { StatementRow } from "./types.js";

/**
 * Документ банка из строки выписки и её разноски. Счета расчётов берутся строго: из выбора, правила или
 * образца С ТЕМ ЖЕ ДОГОВОРОМ. Подстановку «первой строки образца» (fillFromSample) здесь не используем: для
 * нового договора она молча дала бы счета другого.
 */

const CASHFLOW = "СтатьяДвиженияДенежныхСредств_Key";
const EMPTY = "00000000-0000-0000-0000-000000000000";
const isEmpty = (v: unknown) => v === undefined || v === null || v === "" || v === EMPTY;
const SUM_FIELDS = ["СуммаПлатежа", "Сумма"];
/** Время документа фиксировано: предпросмотр и подтверждение должны дать один и тот же payload. */
const DOC_TIME = "T09:00:00";

const pickField = (props: Set<string>, re: RegExp) => [...props].find((p) => re.test(p));

/** Комментарий документа с меткой строки: «Выписка 05.10.2026 № 123 [src:bank:…]». */
export function statementComment(row: StatementRow): string {
  const [y, m, d] = row.date.split("-");
  return withMark(
    `Выписка ${d}.${m}.${y}${row.docNumber ? ` № ${row.docNumber}` : ""}`,
    "bank",
    row.sourceKey,
  );
}

/** Настройки учёта из образца: шапка — всегда, строка — только с тем же договором. */
function copyFromSample(
  f: DocFields,
  header: Record<string, Scalar>,
  line: Record<string, Scalar> | undefined,
  sample: ODataEntity,
  setupHeader: Set<string>,
  setupRow: Set<string>,
  contractRef: string | undefined,
): string[] {
  const filled: string[] = [];
  for (const k of [...setupHeader, CASHFLOW]) {
    if (!f.props.has(k) || !isEmpty(header[k]) || isEmpty(sample[k])) continue;
    header[k] = sample[k] as Scalar;
    if (sample[`${k}_Type`] !== undefined) header[`${k}_Type`] = sample[`${k}_Type`] as Scalar;
    filled.push(k);
  }
  if (line && f.rowTable) {
    const rows = (sample[f.rowTable] as ODataEntity[] | undefined) ?? [];
    const src = contractRef
      ? rows.find((r) => String(r["ДоговорКонтрагента_Key"] ?? "").toLowerCase() === contractRef)
      : rows.length === 1
        ? rows[0]
        : undefined;
    if (!src)
      throw new InputError(
        `В образце нет строки расшифровки ${contractRef ? "с тем же договором" : "(их несколько)"} — укажите счета явно.`,
      );
    for (const k of [...setupRow, CASHFLOW]) {
      if (!f.rowProps.has(k) || !isEmpty(line[k]) || isEmpty(src[k])) continue;
      line[k] = src[k] as Scalar;
      if (src[`${k}_Type`] !== undefined) line[`${k}_Type`] = src[`${k}_Type`] as Scalar;
      filled.push(`${f.rowTable}.${k}`);
    }
  }
  return filled;
}

export async function buildPayment(
  conn: Connection,
  row: StatementRow,
  plan: RowPlan,
): Promise<{ entitySet: string; payload: Record<string, unknown>; notes: string[] }> {
  const set = plan.documentSet;
  if (!set || !plan.orgRef || !plan.orgAccountRef)
    throw new InputError(`Строка ${row.index}: разноска не готова.`);
  const f = await docFields(conn, set);
  if (!f.orgAccount)
    throw new InputError(`${set}: нет поля банковского счёта организации — документ не собрать.`);
  const has = (k: string) => f.props.has(k);
  const amount = row.amountMinor / 100;
  const contractRef = plan.contract?.ref;
  const header: Record<string, Scalar> = { Организация_Key: plan.orgRef, [f.orgAccount]: plan.orgAccountRef };
  if (has("ВидОперации") && plan.operation) header["ВидОперации"] = plan.operation;
  if (plan.counterparty && f.counterparty) {
    header[f.counterparty.field] = plan.counterparty.ref;
    if (f.counterparty.composite)
      header[`${f.counterparty.field}_Type`] = "StandardODATA.Catalog_Контрагенты";
  }
  if (has("ДоговорКонтрагента_Key") && contractRef) header["ДоговорКонтрагента_Key"] = contractRef;
  if (has("СуммаДокумента")) header["СуммаДокумента"] = amount;
  if (has("НазначениеПлатежа")) header["НазначениеПлатежа"] = row.purpose.slice(0, 1000);
  const knpProp = (await conn.getMetadata()).entities
    .get(set)
    ?.properties.find((p) => p.name === "КодНазначенияПлатежа");
  if (row.knp && knpProp && (!knpProp.type || knpProp.type === "Edm.String"))
    header["КодНазначенияПлатежа"] = row.knp;
  // Выписка — факт движения по банку: документ сразу отмечен оплаченным с датой выписки (без этого 1С не проведёт).
  if (has("Оплачено")) header["Оплачено"] = true;
  if (has("ДатаВыписки")) header["ДатаВыписки"] = `${row.date}T00:00:00`;
  if (row.direction === "in" && has("НомерВходящегоДокумента") && row.docNumber)
    header["НомерВходящегоДокумента"] = row.docNumber;
  if (row.direction === "in" && has("ДатаВходящегоДокумента"))
    header["ДатаВходящегоДокумента"] = `${row.date}T00:00:00`;
  if (has("Комментарий")) header["Комментарий"] = statementComment(row);
  if (has(CASHFLOW) && plan.accounts?.cashflowItemRef) header[CASHFLOW] = plan.accounts.cashflowItemRef;

  let line: Record<string, Scalar> | undefined;
  if (f.rowTable) {
    line = {};
    if (contractRef && f.rowProps.has("ДоговорКонтрагента_Key")) line["ДоговорКонтрагента_Key"] = contractRef;
    const sumField = SUM_FIELDS.find((s) => f.rowProps.has(s));
    if (sumField) line[sumField] = amount;
    if (f.rowProps.has(CASHFLOW) && plan.accounts?.cashflowItemRef)
      line[CASHFLOW] = plan.accounts.cashflowItemRef;
    const settle = pickField(f.rowProps, /^СчетУчетаРасчетовСКонтрагентом(БУ)?_Key$/);
    const advance = pickField(f.rowProps, /^СчетУчетаРасчетовПоАвансам(БУ)?_Key$/);
    if (plan.accounts?.settlementAccount) {
      if (!settle) throw new InputError(`${set}: в расшифровке платежа нет поля счёта расчётов.`);
      line[settle] = plan.accounts.settlementAccount;
    }
    if (plan.accounts?.advanceAccount) {
      if (!advance) throw new InputError(`${set}: в расшифровке платежа нет поля счёта авансов.`);
      line[advance] = plan.accounts.advanceAccount;
    }
  }

  const notes: string[] = [];
  if (plan.accounts?.sampleRef) {
    const sampleSet = plan.accounts.sampleSet ?? set;
    const sample = await conn.client.getEntity(
      `${sampleSet}(guid'${plan.accounts.sampleRef}')${buildQuery({})}`,
    );
    const meta = await conn.getMetadata();
    const filled = copyFromSample(
      f,
      header,
      line,
      sample,
      setupFields(meta.entities.get(set)),
      setupFields(f.rowTable ? meta.entities.get(`${set}_${f.rowTable}`) : undefined),
      contractRef,
    );
    notes.push(`Счета из ${plan.accounts.by}: ${filled.join(", ") || "ничего не понадобилось"}.`);
  }

  const { payload, notes: more } = await prepareDocument(conn, {
    entitySet: set,
    date: `${row.date}${DOC_TIME}`,
    fields: header,
    tables: line && f.rowTable ? { [f.rowTable]: [line] } : {},
  });
  notes.push(...more.filter((n) => !/Оплачено не установлено/.test(n)));
  return { entitySet: set, payload, notes };
}
