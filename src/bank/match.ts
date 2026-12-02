import { KZ_KNP } from "../tools/kz-flow.js";
import type { ODataEntity } from "../types/odata.js";
import { pickRule, type BankRule } from "../workflow/rules.js";
import type { Direction, StatementRow } from "./types.js";

/**
 * Разноска строки выписки — без обращений к 1С: всё нужное собирает load.ts. Правила (D2, D3 плана):
 * решения детерминированы; всё неоднозначное останавливает строку (needs_choice), а не угадывается.
 *
 * Порядок: уже разнесена (ссылка или метка) → свой счёт → контрагент → существующий документ (в т.ч. неоплаченная
 * платёжка, которую надо отметить оплаченной) → вид документа и операции → договор → счета расчётов.
 */

/** Сколько согласных между собой прошлых документов нужно, чтобы история решала без подтверждения. */
export const HISTORY_MIN = 3;
/** Окно поиска существующего документа: дата банка ± дни. */
export const DATE_WINDOW_DAYS = 3;

export const DEFAULT_BY_DIRECTION: Record<Direction, { set: string; operation: string; kind: string }> = {
  in: { set: "Document_ПлатежноеПоручениеВходящее", operation: "ОплатаПокупателя", kind: "СПокупателем" },
  out: { set: "Document_ПлатежноеПоручениеИсходящее", operation: "ОплатаПоставщику", kind: "СПоставщиком" },
};

export interface Counterparty {
  ref: string;
  name: string;
  bin?: string | undefined;
}

export interface ExistingDoc {
  set: string;
  ref: string;
  number: string;
  date: string;
  posted: boolean;
  paid?: boolean | undefined;
  amountMinor: number;
  direction: Direction;
  orgAccountRef?: string | undefined;
  counterpartyRef?: string | undefined;
  incomingNumber?: string | undefined;
  /** Метки источника в комментарии («bank:<ключ>»). */
  marks: string[];
}

export interface ContractRow {
  ref: string;
  name: string;
  kind?: string | undefined;
  orgRef?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
}

export interface History {
  /** Прошлые документы людей (без наших меток), новые первыми. */
  samples: Array<{ set: string; operation?: string | undefined; contractRefs: string[]; doc: ODataEntity }>;
}

export interface BankData {
  own: Map<string, { accountRef: string; orgRef: string }>;
  cpByBin: Map<string, Counterparty[]>;
  cpByIik: Map<string, Counterparty[]>;
  counterparties: Map<string, Counterparty>;
  existing: ExistingDoc[];
  /** Документы, найденные по выведенной из строки ссылке (ключ — sourceKey). */
  byDerivedRef: Map<string, ExistingDoc>;
  contracts: Map<string, ContractRow[]>;
  /** Ключ — `${counterpartyRef}|${direction}`. */
  history: Map<string, History>;
  rules: BankRule[];
  /** Опубликованные документы банка и есть ли у них договор. */
  published: Map<string, { hasContract: boolean }>;
  writeDocuments?: readonly string[] | undefined;
}

export interface RowChoice {
  row: number;
  counterpartyRef?: string | undefined;
  documentSet?: string | undefined;
  operation?: string | undefined;
  contractRef?: string | undefined;
  settlementAccount?: string | undefined;
  advanceAccount?: string | undefined;
  cashflowItemRef?: string | undefined;
  existingRef?: string | undefined;
  createNew?: boolean | undefined;
  accept?: boolean | undefined;
  skip?: boolean | undefined;
}

export type RowStatus = "ready" | "needs_choice" | "exists" | "update_existing" | "manual";

export interface RowPlan {
  index: number;
  sourceKey: string;
  status: RowStatus;
  /** Почему такой статус и что сделать — по-русски, для бухгалтера. */
  reasons: string[];
  orgRef?: string | undefined;
  orgAccountRef?: string | undefined;
  existing?: (Omit<ExistingDoc, "marks"> & { how: string }) | undefined;
  candidates?: Array<Omit<ExistingDoc, "marks">> | undefined;
  counterparty?: (Counterparty & { by: string }) | undefined;
  counterpartyOptions?: Counterparty[] | undefined;
  documentSet?: string | undefined;
  operation?: string | undefined;
  operationBy?: string | undefined;
  contract?: { ref: string; name: string; by: string } | undefined;
  contractOptions?: Array<{ ref: string; name: string }> | undefined;
  accounts?:
    | {
        settlementAccount?: string | undefined;
        advanceAccount?: string | undefined;
        cashflowItemRef?: string | undefined;
        sampleRef?: string | undefined;
        sampleSet?: string | undefined;
        by: string;
      }
    | undefined;
  rule?: string | undefined;
}

const TAX_KNP = new Set(Object.keys(KZ_KNP));
const dayNum = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;
const normNumber = (s: string | undefined) => (s ?? "").replace(/\D/g, "").replace(/^0+/, "");
const strip = ({ marks: _marks, ...d }: ExistingDoc) => d;

export function planRow(row: StatementRow, data: BankData, choice?: RowChoice): RowPlan {
  const plan: RowPlan = { index: row.index, sourceKey: row.sourceKey, status: "ready", reasons: [] };
  const hard: string[] = [];
  const soft: string[] = [];
  const done = (status: RowStatus, reason?: string): RowPlan => {
    plan.status = status;
    if (reason) plan.reasons.push(reason);
    return plan;
  };

  if (choice?.skip) return done("manual", "Пропущена по выбору пользователя.");

  // 1. Уже разнесена этим инструментом: по выведенной ссылке или по метке в комментарии.
  const byRef = data.byDerivedRef.get(row.sourceKey);
  const marked = data.existing.find((d) => d.marks.includes(`bank:${row.sourceKey}`));
  const already = byRef ?? marked;
  if (already) {
    plan.existing = { ...strip(already), how: byRef ? "ссылка из строки выписки" : "метка в комментарии" };
    return done(
      "exists",
      `Уже разнесена: ${already.set.replace("Document_", "")} № ${already.number} от ${already.date}.`,
    );
  }

  // 2. Свой счёт и организация.
  const own = data.own.get(row.ownIik);
  if (!own)
    return done("manual", `Свой счёт ${row.ownIik} не найден среди банковских счетов организаций в 1С.`);
  plan.orgRef = own.orgRef;
  plan.orgAccountRef = own.accountRef;
  if (row.ownTransfer) return done("manual", "Перевод между своими счетами — в этой версии вручную.");

  // 3. Правило.
  const picked = pickRule(data.rules, row);
  if (picked.conflict) {
    hard.push(
      `Подходят несколько правил с разными действиями (${picked.conflict.map((r) => r.id).join(", ")}) — уточните правила.`,
    );
  }
  const rule = picked.rule;
  if (rule) plan.rule = rule.id;

  // 4. Контрагент.
  const cpChoice = choice?.counterpartyRef ?? rule?.set.counterpartyRef;
  if (cpChoice) {
    const cp = data.counterparties.get(cpChoice);
    if (cp) plan.counterparty = { ...cp, by: choice?.counterpartyRef ? "выбор пользователя" : "правило" };
    else hard.push(`Контрагент ${cpChoice} не найден в 1С.`);
  } else {
    const byBin = row.bin ? (data.cpByBin.get(row.bin) ?? []) : [];
    const byIik = row.iik ? (data.cpByIik.get(row.iik) ?? []) : [];
    if (byBin.length === 1) plan.counterparty = { ...byBin[0]!, by: "БИН/ИИН" };
    else if (byBin.length > 1) {
      plan.counterpartyOptions = byBin;
      hard.push(`С БИН/ИИН ${row.bin} в 1С несколько контрагентов — выберите counterpartyRef.`);
    } else if (byIik.length === 1) plan.counterparty = { ...byIik[0]!, by: "ИИК" };
    else if (byIik.length > 1) {
      plan.counterpartyOptions = byIik;
      hard.push(`Счёт ${row.iik} принадлежит нескольким контрагентам — выберите counterpartyRef.`);
    }
  }
  const cpRef = plan.counterparty?.ref;

  // 5. Существующий документ без метки: введён вручную или выгружен в банк из 1С.
  const candidates = data.existing.filter(
    (d) =>
      d.direction === row.direction &&
      !d.marks.some((m) => m.startsWith("bank:")) &&
      d.amountMinor === row.amountMinor &&
      Math.abs(dayNum(d.date) - dayNum(row.date)) <= DATE_WINDOW_DAYS &&
      (!d.orgAccountRef || d.orgAccountRef === own.accountRef),
  );
  let existing: ExistingDoc | undefined;
  if (choice?.existingRef) {
    existing = data.existing.find((d) => d.ref === choice.existingRef);
    if (!existing) hard.push(`Документ ${choice.existingRef} не найден среди платежей этого периода.`);
  } else if (!choice?.createNew && candidates.length) {
    const num = normNumber(row.docNumber);
    const strong = num
      ? candidates.filter((d) => normNumber(row.direction === "out" ? d.number : d.incomingNumber) === num)
      : [];
    if (strong.length === 1) existing = strong[0];
    else {
      const similar = strong.length
        ? strong
        : cpRef
          ? candidates.filter((d) => !d.counterpartyRef || d.counterpartyRef === cpRef)
          : candidates;
      if (similar.length) {
        plan.candidates = similar.map(strip);
        return done(
          "needs_choice",
          `В 1С уже есть ${similar.length === 1 ? "похожий платёж" : `${similar.length} похожих платежа`} на ту же сумму ` +
            "рядом по дате. Укажите existingRef (это он) или createNew (это другой платёж).",
        );
      }
    }
  }
  if (existing) {
    plan.existing = {
      ...strip(existing),
      how: choice?.existingRef ? "выбор пользователя" : "номер, сумма и дата",
    };
    if (existing.posted || existing.paid)
      return done(
        "exists",
        `Уже есть в 1С: № ${existing.number} от ${existing.date}${existing.posted ? ", проведён" : ""}.`,
      );
    return done(
      "update_existing",
      `В 1С есть неоплаченный документ № ${existing.number} от ${existing.date}: отметим его оплаченным по выписке, новый не создаём.`,
    );
  }

  // 6. Налоги, взносы, зарплата — отдельные табличные части; в этой версии вручную.
  if (row.knp && TAX_KNP.has(row.knp) && !rule?.set.documentSet && !choice?.documentSet)
    return done(
      "manual",
      `КНП ${row.knp} (${KZ_KNP[row.knp]}) — налоги, взносы и зарплата разносятся вручную в этой версии.`,
    );

  // 7. Вид документа и операции.
  const history = cpRef ? data.history.get(`${cpRef}|${row.direction}`) : undefined;
  const hs = history?.samples ?? [];
  const agree = <T>(f: (s: History["samples"][number]) => T): T | undefined => {
    if (!hs.length) return undefined;
    const v = f(hs[0]!);
    return hs.every((s) => JSON.stringify(f(s)) === JSON.stringify(v)) ? v : undefined;
  };
  const strongHistory = hs.length >= HISTORY_MIN;
  const def = DEFAULT_BY_DIRECTION[row.direction];
  if (choice?.documentSet || choice?.operation) {
    plan.documentSet = choice.documentSet ?? def.set;
    plan.operation = choice.operation ?? def.operation;
    plan.operationBy = "выбор пользователя";
  } else if (rule?.set.documentSet || rule?.set.operation) {
    plan.documentSet = rule.set.documentSet ?? def.set;
    plan.operation = rule.set.operation ?? def.operation;
    plan.operationBy = "правило";
  } else if (agree((s) => s.set) && agree((s) => s.operation)) {
    plan.documentSet = agree((s) => s.set);
    plan.operation = agree((s) => s.operation);
    plan.operationBy = `история (${hs.length} док.)`;
    if (!strongHistory) soft.push(`вид операции по истории всего из ${hs.length} док.`);
  } else if (cpRef) {
    plan.documentSet = def.set;
    plan.operation = def.operation;
    plan.operationBy = "по направлению платежа";
    soft.push(
      hs.length
        ? "прошлые платежи этого контрагента разнесены по-разному"
        : "по этому контрагенту нет истории",
    );
  } else
    hard.push(
      "Контрагент не определён (нет БИН/ИИН и ИИК в справочнике) — укажите counterpartyRef или задайте правило.",
    );

  const set = plan.documentSet;
  const pub = set ? data.published.get(set) : undefined;
  if (set && !pub) return done("manual", `Документ ${set} не опубликован в OData.`);
  if (set && data.writeDocuments && !data.writeDocuments.includes(set))
    return done("manual", `Документ ${set} не входит в ODATA_WRITE_DOCUMENTS.`);

  // 8. Договор.
  if (pub?.hasContract && cpRef) {
    const all = data.contracts.get(cpRef) ?? [];
    const pickedRef = choice?.contractRef ?? rule?.set.contractRef;
    if (pickedRef) {
      const c = all.find((x) => x.ref === pickedRef);
      if (c)
        plan.contract = {
          ref: c.ref,
          name: c.name,
          by: choice?.contractRef ? "выбор пользователя" : "правило",
        };
      else hard.push(`Договор ${pickedRef} не найден у этого контрагента.`);
    } else {
      const kind =
        plan.operation === "ОплатаПокупателя"
          ? "СПокупателем"
          : plan.operation === "ОплатаПоставщику"
            ? "СПоставщиком"
            : undefined;
      const suitable = all.filter(
        (c) =>
          (!kind || !c.kind || c.kind === kind) &&
          (!c.orgRef || c.orgRef === own.orgRef) &&
          (!c.from || c.from <= row.date) &&
          (!c.to || c.to >= row.date),
      );
      const fromHistory = agree((s) => s.contractRefs.join(","));
      const histContract =
        fromHistory && !fromHistory.includes(",") ? suitable.find((c) => c.ref === fromHistory) : undefined;
      if (suitable.length === 1)
        plan.contract = { ref: suitable[0]!.ref, name: suitable[0]!.name, by: "единственный подходящий" };
      else if (histContract) {
        plan.contract = { ref: histContract.ref, name: histContract.name, by: `история (${hs.length} док.)` };
        if (!strongHistory) soft.push(`договор по истории всего из ${hs.length} док.`);
      } else if (suitable.length) {
        plan.contractOptions = suitable.map((c) => ({ ref: c.ref, name: c.name }));
        hard.push(`У контрагента ${suitable.length} подходящих договоров — выберите contractRef.`);
      } else
        hard.push(
          "У контрагента нет подходящего действующего договора — заведите его в 1С или укажите contractRef.",
        );
    }
  }

  // 9. Счета расчётов и статья ДДС: выбор → правило → образец с тем же договором.
  const acc = {
    settlementAccount: choice?.settlementAccount ?? rule?.set.settlementAccount,
    advanceAccount: choice?.advanceAccount ?? rule?.set.advanceAccount,
    cashflowItemRef: choice?.cashflowItemRef ?? rule?.set.cashflowItemRef,
  };
  if (acc.settlementAccount)
    plan.accounts = { ...acc, by: choice?.settlementAccount ? "выбор пользователя" : "правило" };
  else if (set) {
    const contractRef = plan.contract?.ref;
    const sample = hs.find((s) => s.set === set && (!contractRef || s.contractRefs.includes(contractRef)));
    if (sample)
      plan.accounts = {
        ...acc,
        sampleRef: String(sample.doc["Ref_Key"]),
        sampleSet: sample.set,
        by: `образец № ${String(sample.doc["Number"] ?? "")} от ${String(sample.doc["Date"] ?? "").slice(0, 10)}`,
      };
    else
      hard.push(
        "Нет прошлого платежа по этому договору, откуда взять счета расчётов: укажите settlementAccount " +
          `(${row.direction === "in" ? "1210" : "3310"}) и advanceAccount (${row.direction === "in" ? "3510" : "1610"}) или задайте правило.`,
      );
  }

  plan.reasons.push(...hard);
  if (hard.length) return done("needs_choice");
  if (soft.length && !choice?.accept)
    return done("needs_choice", `Подтвердите предложенное (accept): ${soft.join("; ")}.`);
  if (soft.length) plan.reasons.push(`Подтверждено пользователем: ${soft.join("; ")}.`);
  return done("ready");
}
