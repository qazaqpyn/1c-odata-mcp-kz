import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Behavior } from "../../src/config/env.js";
import { BANK_ACC, BIN, BUYER, CONTRACT, ORG, baseStore, fake1C, id, type Row } from "./fake-1c.js";

/** Банковская выписка и подставная 1С с платёжными документами РК — для тестов разноски и контрактных фикстур. */

// ─── Выписка ───

export const OWN = "KZ86125KZT1004100100";
export const SUPPLIER = id(700);
export const SUPPLIER_BIN = "111111111111";
export const A1210 = id(710);
export const A3510 = id(711);
export const A3310 = id(712);
export const A1610 = id(713);
export const CF = id(720);
export const UNPAID_OUT = id(730);
export const IN = "Document_ПлатежноеПоручениеВходящее";
export const OUT = "Document_ПлатежноеПоручениеИсходящее";

export const doc = (lines: Record<string, string>) => [
  "СекцияДокумент=Платежное поручение",
  ...Object.entries(lines).map(([k, v]) => `${k}=${v}`),
  "КонецДокумента",
];

export function statementText(opts: { closing?: string; extra?: string[] } = {}): string {
  return [
    "1CClientBankExchange",
    "ВерсияФормата=1.03",
    "Кодировка=Windows",
    `РасчСчет=${OWN}`,
    "СекцияРасчСчет",
    "ДатаНачала=01.11.2026",
    "ДатаКонца=30.11.2026",
    `РасчСчет=${OWN}`,
    "НачальныйОстаток=100000.00",
    "ВсегоПоступило=150000.00",
    "ВсегоСписано=50000.00",
    `КонечныйОстаток=${opts.closing ?? "200000.00"}`,
    "КонецРасчСчет",
    ...doc({
      Номер: "77",
      Дата: "02.11.2026",
      Сумма: "150000.00",
      ПлательщикСчет: "KZ00BUYER0000000001",
      ПлательщикБИН: BIN,
      Плательщик1: "ТОО TRADESPACE",
      ПолучательСчет: OWN,
      ДатаПоступило: "02.11.2026",
      КНП: "710",
      НазначениеПлатежа: "Оплата по счету 7",
    }),
    ...doc({
      Номер: "45",
      Дата: "03.11.2026",
      Сумма: "50000.00",
      ПлательщикСчет: OWN,
      ПолучательСчет: "KZ00SUPPLIER00000001",
      ПолучательБИН: SUPPLIER_BIN,
      Получатель1: "ТОО Поставщик",
      ДатаСписано: "03.11.2026",
      КНП: "710",
      НазначениеПлатежа: "Оплата за товар",
    }),
    ...(opts.extra ?? []),
    "КонецФайла",
  ].join("\r\n");
}

export const paymentEntities = Object.fromEntries(
  [IN, OUT].flatMap((set) => [
    [
      set,
      {
        properties: [
          ...[
            "Ref_Key",
            "Number",
            "Posted",
            "DeletionMark",
            "Организация_Key",
            "СчетОрганизации_Key",
            "Контрагент_Key",
            "ДоговорКонтрагента_Key",
            "СуммаДокумента",
            "ВидОперации",
            "НазначениеПлатежа",
            "Оплачено",
            "НомерВходящегоДокумента",
            "Комментарий",
            "СтатьяДвиженияДенежныхСредств_Key",
          ].map((name) => ({ name })),
          { name: "Date", type: "Edm.DateTime" },
          { name: "ДатаВыписки", type: "Edm.DateTime" },
          { name: "ДатаВходящегоДокумента", type: "Edm.DateTime" },
          { name: "КодНазначенияПлатежа", type: "Edm.String" },
          { name: "РасшифровкаПлатежа", type: `Collection(StandardODATA.${set}_РасшифровкаПлатежа_RowType)` },
        ],
        navigations: [],
      },
    ],
    [
      `${set}_РасшифровкаПлатежа`,
      {
        properties: [
          "LineNumber",
          "ДоговорКонтрагента_Key",
          "СуммаПлатежа",
          "СчетУчетаРасчетовСКонтрагентом_Key",
          "СчетУчетаРасчетовПоАвансам_Key",
          "СтатьяДвиженияДенежныхСредств_Key",
        ].map((name) => ({ name })),
        navigations: [
          { name: "СчетУчетаРасчетовСКонтрагентом", toType: "ChartOfAccounts_Типовой" },
          { name: "СчетУчетаРасчетовПоАвансам", toType: "ChartOfAccounts_Типовой" },
        ],
      },
    ],
  ]),
);

export const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

export function bankStore() {
  const store = baseStore();
  store["Catalog_БанковскиеСчета"] = [
    ...store["Catalog_БанковскиеСчета"]!.map((r) => ({ ...r, DeletionMark: false })),
    {
      Ref_Key: id(740),
      НомерСчета: "KZ00SUPPLIER00000001",
      Owner: SUPPLIER,
      Owner_Type: "StandardODATA.Catalog_Контрагенты",
      DeletionMark: false,
    },
  ];
  store["Catalog_Контрагенты"] = [
    ...store["Catalog_Контрагенты"]!,
    {
      Ref_Key: SUPPLIER,
      Description: "ТОО Поставщик",
      ИдентификационныйКодЛичности: SUPPLIER_BIN,
      DeletionMark: false,
    },
  ];
  store["ChartOfAccounts_Типовой"] = [
    { Ref_Key: A1210, Code: "1210" },
    { Ref_Key: A3510, Code: "3510" },
    { Ref_Key: A3310, Code: "3310" },
    { Ref_Key: A1610, Code: "1610" },
  ];
  const past = (n: number, amount: number): Row => ({
    Ref_Key: id(750 + n),
    Number: `0000000000${n}`,
    Date: `${daysAgo(30 + n * 10)}T10:00:00`,
    Posted: true,
    DeletionMark: false,
    Организация_Key: ORG,
    СчетОрганизации_Key: BANK_ACC,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: CONTRACT,
    ВидОперации: "ОплатаПокупателя",
    СуммаДокумента: amount,
    Оплачено: true,
    Комментарий: "",
    РасшифровкаПлатежа: [
      {
        LineNumber: 1,
        ДоговорКонтрагента_Key: CONTRACT,
        СуммаПлатежа: amount,
        СчетУчетаРасчетовСКонтрагентом_Key: A1210,
        СчетУчетаРасчетовПоАвансам_Key: A3510,
        СтатьяДвиженияДенежныхСредств_Key: CF,
      },
    ],
  });
  store[IN] = [past(1, 1000), past(2, 2000), past(3, 3000)];
  store[OUT] = [
    {
      Ref_Key: UNPAID_OUT,
      Number: "00000000045",
      Date: "2026-11-03T10:00:00",
      Posted: false,
      DeletionMark: false,
      Организация_Key: ORG,
      СчетОрганизации_Key: BANK_ACC,
      Контрагент_Key: SUPPLIER,
      ВидОперации: "ОплатаПоставщику",
      СуммаДокумента: 50000,
      Оплачено: false,
      Комментарий: "Оплата поставщику",
    },
  ];
  return store;
}

export function setup(opts: { readOnly?: boolean } = {}) {
  const f = fake1C({ store: bankStore(), entities: paymentEntities, readOnly: opts.readOnly ?? false });
  const inbox = mkdtempSync(join(tmpdir(), "inbox-"));
  writeFileSync(join(inbox, "nov.txt"), statementText());
  Object.assign(f.conn.behavior as Behavior, {
    bankInbox: inbox,
    rulesDir: mkdtempSync(join(tmpdir(), "rules-")),
  });
  return f;
}
