import type { Connection } from "../context.js";
import { CATALOGS } from "../config/mapping.js";
import { catalogFields } from "../odata/catalog-fields.js";
import { counterpartyContracts } from "../odata/contracts.js";
import { fetchAll } from "../odata/pagination.js";
import { and, cmp, odataGuid, odataString, or } from "../odata/query.js";
import type { ODataEntity } from "../types/odata.js";
import { derivedRef, marksIn } from "../workflow/mark.js";
import { BANK_DOCUMENTS, pickRule, type BankRule } from "../workflow/rules.js";
import {
  DATE_WINDOW_DAYS,
  type BankData,
  type ContractRow,
  type Counterparty,
  type ExistingDoc,
  type History,
  type RowChoice,
} from "./match.js";
import { toMinor, type Direction, type StatementRow } from "./types.js";

/**
 * Чтение из 1С всего, что нужно разноске (planRow): свои счета, контрагенты по БИН/ИИН и ИИК, платежи периода
 * (проведённые и нет — неоплаченная платёжка тоже «уже есть»), договоры и прошлые платежи контрагентов.
 * Имена полей документов берутся из $metadata: в разных релизах они различаются.
 */

export const DIRECTION_OF: Record<string, Direction> = {
  Document_ПлатежноеПоручениеВходящее: "in",
  Document_ПлатежныйОрдерПоступлениеДенежныхСредств: "in",
  Document_ПлатежноеПоручениеИсходящее: "out",
  Document_ПлатежныйОрдерСписаниеДенежныхСредств: "out",
};

export const ORG_ACCOUNT_FIELDS = ["СчетОрганизации_Key", "БанковскийСчетОрганизации_Key"];
const EMPTY = "00000000-0000-0000-0000-000000000000";
const HISTORY_DAYS = 365;
const HISTORY_DOCS = 10;
const BATCH = 20;

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const ref = (v: unknown) => {
  const s = str(v).replace(/[{}]/g, "").toLowerCase();
  return s && s !== EMPTY ? s : undefined;
};
const day = (v: unknown) => str(v).slice(0, 10);
const shift = (d: string, days: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const chunks = <T>(xs: T[], n = BATCH): T[][] =>
  Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

export interface DocFields {
  props: Set<string>;
  orgAccount?: string | undefined;
  counterparty?: { field: string; composite: boolean } | undefined;
  rowTable?: string | undefined;
  rowProps: Set<string>;
}

/** Поля документа банка в этой базе. */
export async function docFields(conn: Connection, set: string): Promise<DocFields> {
  const meta = await conn.getMetadata();
  const props = new Set(meta.entities.get(set)?.properties.map((p) => p.name) ?? []);
  const rowTable = props.has("РасшифровкаПлатежа") ? "РасшифровкаПлатежа" : undefined;
  const rowProps = new Set(
    (rowTable ? meta.entities.get(`${set}_${rowTable}`)?.properties.map((p) => p.name) : undefined) ?? [],
  );
  return {
    props,
    orgAccount: ORG_ACCOUNT_FIELDS.find((f) => props.has(f)),
    counterparty: props.has("Контрагент_Key")
      ? { field: "Контрагент_Key", composite: false }
      : props.has("Контрагент")
        ? { field: "Контрагент", composite: true }
        : undefined,
    rowTable,
    rowProps,
  };
}

function toExisting(set: string, f: DocFields, r: ODataEntity): ExistingDoc {
  return {
    set,
    ref: ref(r["Ref_Key"]) ?? "",
    number: str(r["Number"]),
    date: day(r["Date"]),
    posted: r["Posted"] === true,
    paid: f.props.has("Оплачено") ? r["Оплачено"] === true : undefined,
    amountMinor: toMinor(String(r["СуммаДокумента"] ?? "0")) ?? 0,
    direction: DIRECTION_OF[set]!,
    orgAccountRef: f.orgAccount ? ref(r[f.orgAccount]) : undefined,
    counterpartyRef: f.counterparty ? ref(r[f.counterparty.field]) : undefined,
    incomingNumber: str(r["НомерВходящегоДокумента"]) || undefined,
    marks: marksIn(r["Комментарий"]),
  };
}

/** Контрагенты по списку отборов (пачками), без помеченных на удаление. */
async function counterpartiesWhere(conn: Connection, filters: string[]): Promise<Counterparty[]> {
  const set = CATALOGS.counterparties[0]!;
  if (!filters.length || !(await conn.available()).has(set)) return [];
  const f = await catalogFields(conn, set);
  const out: Counterparty[] = [];
  for (const part of chunks(filters)) {
    const { rows } = await fetchAll(
      conn.client,
      set,
      {
        filter: and(or(...part), cmp("DeletionMark", "eq", "false")),
        select: [f.ref, f.name, ...(f.inn ? [f.inn] : [])],
      },
      100,
      1000,
    );
    for (const r of rows)
      out.push({
        ref: ref(r[f.ref])!,
        name: str(r[f.name]),
        bin: f.inn ? str(r[f.inn]) || undefined : undefined,
      });
  }
  return out;
}

export async function loadBankData(
  conn: Connection,
  rows: readonly StatementRow[],
  rules: readonly BankRule[],
  choices: readonly RowChoice[],
): Promise<BankData> {
  const available = await conn.available();
  const meta = await conn.getMetadata();
  const data: BankData = {
    own: new Map(),
    cpByBin: new Map(),
    cpByIik: new Map(),
    counterparties: new Map(),
    existing: [],
    byDerivedRef: new Map(),
    contracts: new Map(),
    history: new Map(),
    rules: [...rules],
    published: new Map(),
    writeDocuments: conn.behavior.writeDocuments,
  };
  const fields = new Map<string, DocFields>();
  for (const set of BANK_DOCUMENTS) {
    if (!available.has(set)) continue;
    const f = await docFields(conn, set);
    fields.set(set, f);
    data.published.set(set, {
      hasContract: f.props.has("ДоговорКонтрагента_Key") || f.rowProps.has("ДоговорКонтрагента_Key"),
    });
  }

  // Организации — чтобы отличить счёт организации от счёта контрагента при владельце без типа.
  const orgSet = CATALOGS.organizations?.[0] ?? "Catalog_Организации";
  const orgs = available.has(orgSet)
    ? new Set(
        (await fetchAll(conn.client, orgSet, { select: ["Ref_Key"] }, 100, 1000)).rows.map((r) =>
          ref(r["Ref_Key"])!,
        ),
      )
    : new Set<string>();

  // Банковские счета: свои ИИК и ИИК контрагентов из выписки.
  const accSet = CATALOGS.bankAccounts[0]!;
  const iiks = [...new Set(rows.flatMap((r) => [r.ownIik, r.iik ?? ""]).filter(Boolean))];
  const cpAccountOwners = new Map<string, string[]>();
  if (available.has(accSet) && iiks.length) {
    const props = new Set(meta.entities.get(accSet)?.properties.map((p) => p.name) ?? []);
    const owner = ["Owner_Key", "Owner", "Владелец_Key", "Владелец"].find((p) => props.has(p));
    for (const part of chunks(iiks)) {
      const { rows: accs } = await fetchAll(
        conn.client,
        accSet,
        {
          filter: and(
            or(...part.map((n) => cmp("НомерСчета", "eq", odataString(n)))),
            cmp("DeletionMark", "eq", "false"),
          ),
        },
        100,
        1000,
      );
      for (const a of accs) {
        const iik = str(a["НомерСчета"]).replace(/\s+/g, "").toUpperCase();
        const ownerRef = owner ? ref(a[owner]) : undefined;
        if (!ownerRef) continue;
        const type = str(a[`${owner}_Type`]);
        const isOrg = type ? type.endsWith("Catalog_Организации") : orgs.has(ownerRef);
        if (isOrg) data.own.set(iik, { accountRef: ref(a["Ref_Key"])!, orgRef: ownerRef });
        else if (!type || type.endsWith("Catalog_Контрагенты"))
          cpAccountOwners.set(iik, [...(cpAccountOwners.get(iik) ?? []), ownerRef]);
      }
    }
  }

  // Контрагенты: по БИН/ИИН, по владельцам счетов, из правил и выбора пользователя.
  const cpSet = CATALOGS.counterparties[0]!;
  const cpf = available.has(cpSet) ? await catalogFields(conn, cpSet) : undefined;
  const bins = [...new Set(rows.map((r) => r.bin).filter((b): b is string => !!b))];
  const refs = new Set<string>([
    ...[...cpAccountOwners.values()].flat(),
    ...rules.map((r) => r.set.counterpartyRef?.toLowerCase()).filter((x): x is string => !!x),
    ...choices.map((c) => c.counterpartyRef?.toLowerCase()).filter((x): x is string => !!x),
  ]);
  const found = await counterpartiesWhere(conn, [
    ...(cpf?.inn ? bins.map((b) => cmp(cpf.inn, "eq", odataString(b))) : []),
    ...[...refs].map((r) => cmp("Ref_Key", "eq", odataGuid(r))),
  ]);
  for (const cp of found) data.counterparties.set(cp.ref, cp);
  for (const cp of data.counterparties.values())
    if (cp.bin && bins.includes(cp.bin)) data.cpByBin.set(cp.bin, [...(data.cpByBin.get(cp.bin) ?? []), cp]);
  for (const [iik, owners] of cpAccountOwners) {
    const cps = [...new Set(owners)]
      .map((o) => data.counterparties.get(o))
      .filter((c): c is Counterparty => !!c);
    if (cps.length) data.cpByIik.set(iik, cps);
  }

  // Платежи периода — все, включая непроведённые и помеченные на удаление (по ним — только ссылки из строк).
  if (rows.length) {
    const dates = rows.map((r) => r.date).sort();
    const from = shift(dates[0]!, -DATE_WINDOW_DAYS);
    const to = shift(dates[dates.length - 1]!, DATE_WINDOW_DAYS);
    const derived = new Map(
      rows.map((r) => [derivedRef(conn.cfg.baseUrl, "bank", r.sourceKey), r.sourceKey]),
    );
    for (const [set, f] of fields) {
      const { rows: docs } = await fetchAll(
        conn.client,
        set,
        {
          filter: and(
            cmp("Date", "ge", `datetime'${from}T00:00:00'`),
            cmp("Date", "le", `datetime'${to}T23:59:59'`),
          ),
        },
        conn.behavior.pageSize,
        conn.behavior.maxRows,
      );
      for (const d of docs) {
        const e = toExisting(set, f, d);
        const key = derived.get(e.ref);
        if (key) data.byDerivedRef.set(key, e);
        if (d["DeletionMark"] !== true) data.existing.push(e);
      }
    }
  }

  // Договоры и история — для контрагентов, которых разноска может выбрать.
  const candidates = new Map<string, Set<Direction>>();
  const note = (cp: string | undefined, dir: Direction) => {
    if (!cp) return;
    candidates.set(cp, (candidates.get(cp) ?? new Set()).add(dir));
  };
  for (const r of rows) {
    const c = choices.find((x) => x.row === r.index)?.counterpartyRef?.toLowerCase();
    const rule = pickRule(rules, r).rule?.set.counterpartyRef?.toLowerCase();
    const byBin = r.bin ? data.cpByBin.get(r.bin) : undefined;
    const byIik = r.iik ? data.cpByIik.get(r.iik) : undefined;
    for (const cp of [c, rule, ...(byBin ?? []).map((x) => x.ref), ...(byIik ?? []).map((x) => x.ref)])
      note(cp, r.direction);
  }
  const since = shift(new Date().toISOString().slice(0, 10), -HISTORY_DAYS);
  for (const [cp, dirs] of candidates) {
    data.contracts.set(
      cp,
      (await counterpartyContracts(conn, cp)).map((c): ContractRow => ({
        ref: ref(c["Ref_Key"])!,
        name: str(c["Description"]),
        kind: str(c["ВидДоговора"]) || undefined,
        orgRef: ref(c["Организация_Key"]),
        from: day(c["ДатаНачалаДействияДоговора"]).startsWith("0001")
          ? undefined
          : day(c["ДатаНачалаДействияДоговора"]) || undefined,
        to: day(c["ДатаОкончанияДействияДоговора"]).startsWith("0001")
          ? undefined
          : day(c["ДатаОкончанияДействияДоговора"]) || undefined,
      })),
    );
    for (const dir of dirs) data.history.set(`${cp}|${dir}`, await historyOf(conn, fields, cp, dir, since));
  }
  return data;
}

/** Прошлые проведённые платежи контрагента, сделанные людьми (без наших меток), новые первыми. */
async function historyOf(
  conn: Connection,
  fields: Map<string, DocFields>,
  cp: string,
  dir: Direction,
  since: string,
): Promise<History> {
  const samples: History["samples"] = [];
  for (const [set, f] of fields) {
    if (DIRECTION_OF[set] !== dir || !f.counterparty) continue;
    const byCp = f.counterparty.composite
      ? `${f.counterparty.field} eq cast(${odataGuid(cp)}, 'Catalog_Контрагенты')`
      : cmp(f.counterparty.field, "eq", odataGuid(cp));
    const { rows } = await fetchAll(
      conn.client,
      set,
      {
        filter: and(
          byCp,
          cmp("Posted", "eq", "true"),
          cmp("DeletionMark", "eq", "false"),
          cmp("Date", "ge", `datetime'${since}T00:00:00'`),
        ),
        orderby: "Date desc",
      },
      HISTORY_DOCS,
      HISTORY_DOCS,
    );
    for (const d of rows) {
      if (marksIn(d["Комментарий"]).some((m) => m.startsWith("bank:"))) continue;
      const lines = (f.rowTable ? (d[f.rowTable] as ODataEntity[] | undefined) : undefined) ?? [];
      const contractRefs = [
        ...new Set(
          [ref(d["ДоговорКонтрагента_Key"]), ...lines.map((l) => ref(l["ДоговорКонтрагента_Key"]))].filter(
            (x): x is string => !!x,
          ),
        ),
      ];
      samples.push({ set, operation: str(d["ВидОперации"]) || undefined, contractRefs, doc: d });
    }
  }
  samples.sort((a, b) => str(b.doc["Date"]).localeCompare(str(a.doc["Date"])));
  return { samples: samples.slice(0, HISTORY_DOCS) };
}
