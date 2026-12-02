/**
 * Банковская выписка в нормализованном виде: от формата файла не зависит. Суммы — в тиынах (целые), чтобы
 * сравнение и сверка остатков не страдали от плавающей точки. Даты — YYYY-MM-DD.
 */

export type Direction = "in" | "out";

export interface StatementRow {
  /** Порядковый номер строки в файле, с 1. По нему пользователь выбирает строки. */
  index: number;
  /** Свой счёт (ИИК), по которому прошло движение. */
  ownIik: string;
  /** Дата движения по банку (поступило / списано). */
  date: string;
  /** Номер платёжного документа банка. */
  docNumber: string;
  /** Уникальный идентификатор операции, если банк его выгружает. */
  bankRef?: string | undefined;
  direction: Direction;
  amountMinor: number;
  /** Наименование контрагента. */
  name: string;
  /** БИН/ИИН контрагента (12 цифр), если есть. */
  bin?: string | undefined;
  /** ИИК контрагента. */
  iik?: string | undefined;
  bik?: string | undefined;
  /** КНП — код назначения платежа (3 цифры). */
  knp?: string | undefined;
  purpose: string;
  /** Оба счёта свои: перевод между своими счетами. */
  ownTransfer: boolean;
  /** Номер повтора одинаковой строки в файле (с 1): две одинаковые оплаты в один день — две строки. */
  occurrence: number;
  /** Ключ строки для метки в 1С и защиты от повторной загрузки (16 hex). */
  sourceKey: string;
}

export interface StatementAccount {
  iik: string;
  from?: string | undefined;
  to?: string | undefined;
  openingMinor?: number | undefined;
  closingMinor?: number | undefined;
  /** Итоги по данным банка (ВсегоПоступило / ВсегоСписано), если есть в файле. */
  totalInMinor?: number | undefined;
  totalOutMinor?: number | undefined;
  /** Итоги по строкам файла. */
  rowsInMinor: number;
  rowsOutMinor: number;
}

export interface Statement {
  format: "1CClientBankExchange";
  encoding: string;
  sha256: string;
  accounts: StatementAccount[];
  rows: StatementRow[];
  warnings: string[];
}

export const toMinor = (s: string): number | undefined => {
  const m = /^(-?)(\d+)(?:[.,](\d{1,2}))?$/.exec(s.replace(/\s+/g, ""));
  if (!m) return undefined;
  const v = Number(m[2]) * 100 + Number((m[3] ?? "").padEnd(2, "0"));
  return m[1] ? -v : v;
};

export const fromMinor = (v: number): number => Math.round(v) / 100;
