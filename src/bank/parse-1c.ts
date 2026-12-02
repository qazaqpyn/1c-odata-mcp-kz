import { createHash } from "node:crypto";
import { InputError } from "../errors.js";
import {
  toMinor,
  type Direction,
  type Statement,
  type StatementAccount,
  type StatementRow,
} from "./types.js";

/**
 * Разбор выписки в формате обмена 1С с клиент-банком (1CClientBankExchange, текст «ключ=значение»).
 *
 * Имена полей документа в казахстанских выгрузках банков могут отличаться от российского стандарта (ИИК вместо
 * «Счёт», БИН/ИИН вместо ИНН, КНП). Поэтому для каждого поля — список вариантов; первый найденный выигрывает.
 * ДОПУЩЕНИЕ: варианты ниже подобраны по формату обмена и не сверены с образцами банков — проверить на реальных
 * выписках и дополнить.
 *
 * Файл отвергается целиком, если в нём нет обязательных полей, суммы не разбираются, остатки не сходятся с
 * движениями или движение нельзя отнести к своему счёту. Частичная загрузка выписки хуже, чем никакой.
 */

const ALIASES = {
  payerAccount: ["ПлательщикСчет", "ПлательщикИИК", "ПлательщикРасчСчет", "ПлательщикIBAN"],
  payerId: [
    "ПлательщикБИН",
    "ПлательщикИИН",
    "ПлательщикИНН",
    "ПлательщикИдентификационныйКод",
    "ПлательщикБИНИИН",
  ],
  payerName: ["Плательщик1", "Плательщик", "ПлательщикНаименование"],
  payerBik: ["ПлательщикБИК"],
  payeeAccount: ["ПолучательСчет", "ПолучательИИК", "ПолучательРасчСчет", "ПолучательIBAN"],
  payeeId: [
    "ПолучательБИН",
    "ПолучательИИН",
    "ПолучательИНН",
    "ПолучательИдентификационныйКод",
    "ПолучательБИНИИН",
  ],
  payeeName: ["Получатель1", "Получатель", "ПолучательНаименование"],
  payeeBik: ["ПолучательБИК"],
  knp: ["КНП", "КодНазначенияПлатежа", "КодНазначения"],
  bankRef: ["ИдентификаторПлатежа", "ИдентификаторДокумента", "Референс", "НомерТранзакции"],
} as const;

const MAX_ERRORS = 20;

const normIik = (s: string | undefined): string => (s ?? "").replace(/\s+/g, "").toUpperCase();

/** 31.12.2026 или 2026-12-31 → 2026-12-31. */
function isoDate(s: string | undefined): string | undefined {
  const v = (s ?? "").trim();
  let m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(v);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : undefined;
}

/** Кодировка: UTF-8 (строгая проверка), иначе Windows-1251; «Кодировка=DOS» — CP866. */
export function decodeStatement(buf: Buffer): { text: string; encoding: string } {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return { text: text.replace(/^\uFEFF/, ""), encoding: "utf-8" };
  } catch {
    // не UTF-8
  }
  // Значение «DOS» — латиница, читается в любой однобайтовой кодировке; ключ «Кодировка» — нет.
  const head = buf.subarray(0, 2000).toString("latin1").split(/\r?\n/).slice(0, 15);
  if (head.some((l) => /^[^=]+=DOS\s*$/.test(l)))
    return { text: new TextDecoder("ibm866").decode(buf), encoding: "cp866" };
  return { text: new TextDecoder("windows-1251").decode(buf), encoding: "windows-1251" };
}

type Fields = Map<string, string>;
const pick = (f: Fields, names: readonly string[]): string | undefined => {
  for (const n of names) {
    const v = f.get(n)?.trim();
    if (v) return v;
  }
  return undefined;
};

/** Ключ строки: при идентификаторе операции банка — по нему, иначе по существенным полям и номеру повтора. */
function keyOf(r: Omit<StatementRow, "sourceKey" | "occurrence" | "index">, occurrence: number): string {
  const parts = r.bankRef
    ? ["ref", r.ownIik, r.bankRef]
    : [
        "row",
        r.ownIik,
        r.date,
        r.docNumber,
        r.direction,
        r.amountMinor,
        normIik(r.iik) || r.bin || "",
        occurrence,
      ];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

export function parse1CStatement(buf: Buffer): Statement {
  const { text, encoding } = decodeStatement(buf);
  const lines = text.split(/\r?\n/);
  const first = lines.find((l) => l.trim() !== "")?.trim();
  if (first !== "1CClientBankExchange")
    throw new InputError(
      "Файл не в формате обмена 1С с банком: первая строка должна быть «1CClientBankExchange».",
    );

  const errors: string[] = [];
  const warnings: string[] = [];
  const own = new Set<string>();
  const sections: Array<Fields & { line?: number }> = [];
  const docs: Array<{ fields: Fields; line: number; kind: string }> = [];
  let current: { kind: "account" | "doc"; fields: Fields; line: number; docKind: string } | undefined;
  let ended = false;

  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line === "1CClientBankExchange") return;
    const eq = line.indexOf("=");
    const key = eq >= 0 ? line.slice(0, eq).trim() : line;
    const value = eq >= 0 ? line.slice(eq + 1) : "";
    if (key === "КонецФайла") {
      ended = true;
      return;
    }
    if (key === "СекцияРасчСчет") {
      current = { kind: "account", fields: new Map(), line: i + 1, docKind: "" };
      return;
    }
    if (key === "КонецРасчСчет") {
      if (current?.kind === "account") sections.push(current.fields);
      current = undefined;
      return;
    }
    if (key === "СекцияДокумент") {
      current = { kind: "doc", fields: new Map(), line: i + 1, docKind: value.trim() };
      return;
    }
    if (key === "КонецДокумента") {
      if (current?.kind === "doc")
        docs.push({ fields: current.fields, line: current.line, kind: current.docKind });
      current = undefined;
      return;
    }
    if (current) {
      // Многострочное назначение: НазначениеПлатежа1..6 склеиваем ниже, повтор ключа — дописываем.
      const prev = current.fields.get(key);
      current.fields.set(
        key,
        prev !== undefined && key.startsWith("Назначение") ? `${prev} ${value}` : value,
      );
    } else if (key === "РасчСчет") own.add(normIik(value));
  });
  if (!ended) warnings.push("Нет строки «КонецФайла» — файл мог быть обрезан. Проверьте итоги.");
  if (current) errors.push(`Секция со строки ${current.line} не закрыта — файл обрезан.`);

  const accounts = new Map<string, StatementAccount>();
  for (const s of sections) {
    const iik = normIik(s.get("РасчСчет"));
    if (!iik) {
      errors.push("Секция остатков без РасчСчет.");
      continue;
    }
    own.add(iik);
    const money = (k: string) => {
      const v = s.get(k)?.trim();
      if (!v) return undefined;
      const m = toMinor(v);
      if (m === undefined) errors.push(`Счёт ${iik}: не разобрана сумма ${k}=${v}.`);
      return m;
    };
    accounts.set(iik, {
      iik,
      from: isoDate(s.get("ДатаНачала")),
      to: isoDate(s.get("ДатаКонца")),
      openingMinor: money("НачальныйОстаток"),
      closingMinor: money("КонечныйОстаток"),
      totalInMinor: money("ВсегоПоступило"),
      totalOutMinor: money("ВсегоСписано"),
      rowsInMinor: 0,
      rowsOutMinor: 0,
    });
  }
  if (!own.size) errors.push("В файле не указан свой счёт (РасчСчет) — нельзя понять направление платежей.");

  type Draft = Omit<StatementRow, "sourceKey" | "occurrence" | "index">;
  const drafts: Draft[] = [];
  for (const d of docs) {
    const f = d.fields;
    const where = `документ со строки ${d.line}`;
    const payer = normIik(pick(f, ALIASES.payerAccount));
    const payee = normIik(pick(f, ALIASES.payeeAccount));
    const payerOwn = own.has(payer);
    const payeeOwn = own.has(payee);
    let direction: Direction | undefined;
    if (payeeOwn && !payerOwn) direction = "in";
    else if (payerOwn && !payeeOwn) direction = "out";
    else if (payerOwn && payeeOwn) direction = f.get("ДатаСписано")?.trim() ? "out" : "in";
    if (!direction) {
      errors.push(
        `${where}: ни плательщик (${payer || "—"}), ни получатель (${payee || "—"}) — не свой счёт.`,
      );
      continue;
    }
    const amount = toMinor(f.get("Сумма") ?? "");
    if (amount === undefined || amount <= 0) {
      errors.push(`${where}: не разобрана сумма «${f.get("Сумма") ?? ""}».`);
      continue;
    }
    const date =
      isoDate(direction === "in" ? f.get("ДатаПоступило") : f.get("ДатаСписано")) ?? isoDate(f.get("Дата"));
    if (!date) {
      errors.push(`${where}: нет даты.`);
      continue;
    }
    const docNumber = (f.get("Номер") ?? "").trim();
    if (!docNumber) warnings.push(`${where}: нет номера документа.`);
    const other = direction === "in" ? "payer" : "payee";
    const id = pick(f, other === "payer" ? ALIASES.payerId : ALIASES.payeeId)?.replace(/\s+/g, "");
    const knp = pick(f, ALIASES.knp);
    const purpose = [
      f.get("НазначениеПлатежа") ?? "",
      ...[1, 2, 3, 4, 5, 6].map((n) => f.get(`НазначениеПлатежа${n}`) ?? ""),
    ]
      .map((s) => s.trim())
      .filter(Boolean)
      .join(" ");
    drafts.push({
      ownIik: direction === "in" ? payee : payer,
      date,
      docNumber,
      bankRef: pick(f, ALIASES.bankRef),
      direction,
      amountMinor: amount,
      name: pick(f, other === "payer" ? ALIASES.payerName : ALIASES.payeeName) ?? "",
      bin: id && /^\d{12}$/.test(id) ? id : undefined,
      iik: (direction === "in" ? payer : payee) || undefined,
      bik: pick(f, other === "payer" ? ALIASES.payerBik : ALIASES.payeeBik),
      knp: knp && /^\d{3}$/.test(knp) ? knp : undefined,
      purpose,
      ownTransfer: payerOwn && payeeOwn,
    });
    if (id && !/^\d{12}$/.test(id))
      warnings.push(`${where}: БИН/ИИН «${id}» не из 12 цифр — не используется.`);
    if (knp && !/^\d{3}$/.test(knp)) warnings.push(`${where}: КНП «${knp}» не из 3 цифр — не используется.`);
  }

  // Номер повтора одинаковых строк и ключ строки.
  const seen = new Map<string, number>();
  const rows: StatementRow[] = drafts.map((d, i) => {
    const base = JSON.stringify([
      d.ownIik,
      d.date,
      d.docNumber,
      d.direction,
      d.amountMinor,
      normIik(d.iik) || d.bin || "",
      d.bankRef ?? "",
    ]);
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    return { index: i + 1, ...d, occurrence, sourceKey: keyOf(d, occurrence) };
  });
  for (const r of rows)
    if (r.occurrence > 1)
      warnings.push(
        `Строка ${r.index}: такая же строка уже есть в файле (повтор № ${r.occurrence}) — считается отдельной операцией.`,
      );

  // Итоги и остатки по каждому счёту.
  for (const r of rows) {
    let acc = accounts.get(r.ownIik);
    if (!acc) {
      acc = { iik: r.ownIik, rowsInMinor: 0, rowsOutMinor: 0 };
      accounts.set(r.ownIik, acc);
    }
    if (r.direction === "in") acc.rowsInMinor += r.amountMinor;
    else acc.rowsOutMinor += r.amountMinor;
    if ((acc.from && r.date < acc.from) || (acc.to && r.date > acc.to))
      warnings.push(`Строка ${r.index}: дата ${r.date} вне периода выписки по счёту ${acc.iik}.`);
  }
  for (const a of accounts.values()) {
    if (a.totalInMinor !== undefined && a.totalInMinor !== a.rowsInMinor)
      errors.push(
        `Счёт ${a.iik}: ВсегоПоступило ${a.totalInMinor / 100} ≠ сумме строк ${a.rowsInMinor / 100}.`,
      );
    if (a.totalOutMinor !== undefined && a.totalOutMinor !== a.rowsOutMinor)
      errors.push(
        `Счёт ${a.iik}: ВсегоСписано ${a.totalOutMinor / 100} ≠ сумме строк ${a.rowsOutMinor / 100}.`,
      );
    if (a.openingMinor !== undefined && a.closingMinor !== undefined) {
      const expected = a.openingMinor + a.rowsInMinor - a.rowsOutMinor;
      if (expected !== a.closingMinor)
        errors.push(
          `Счёт ${a.iik}: начальный остаток + поступления − списания = ${expected / 100}, а конечный остаток ${a.closingMinor / 100}.`,
        );
    } else
      warnings.push(
        `Счёт ${a.iik}: в файле нет начального или конечного остатка — сверка остатков невозможна.`,
      );
  }
  if (!rows.length && !errors.length) warnings.push("В выписке нет движений.");
  if (errors.length)
    throw new InputError(
      `Выписка не принята (${errors.length} ошиб.): ${errors.slice(0, MAX_ERRORS).join(" ")}` +
        (errors.length > MAX_ERRORS ? ` …и ещё ${errors.length - MAX_ERRORS}.` : ""),
    );
  return {
    format: "1CClientBankExchange",
    encoding,
    sha256: createHash("sha256").update(buf).digest("hex"),
    accounts: [...accounts.values()],
    rows,
    warnings,
  };
}
