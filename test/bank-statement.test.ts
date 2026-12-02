import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { readInboxFile } from "../src/bank/inbox.js";
import { planRow, type BankData, type ExistingDoc } from "../src/bank/match.js";
import { parse1CStatement } from "../src/bank/parse-1c.js";
import type { StatementRow } from "../src/bank/types.js";
import { derivedRef, marksIn } from "../src/workflow/mark.js";
import { BANK_ACC, BIN, BUYER, CONTRACT, ORG, id } from "./support/fake-1c.js";
import {
  CF,
  IN,
  OUT,
  OWN,
  SUPPLIER_BIN,
  UNPAID_OUT,
  A1210,
  A3510,
  doc,
  setup,
  statementText,
} from "./support/bank.js";

describe("разбор выписки 1CClientBankExchange", () => {
  it("строки, направление, суммы в тиынах, сверка остатков", () => {
    const st = parse1CStatement(Buffer.from(statementText(), "utf8"));
    expect(st.rows).toHaveLength(2);
    expect(st.rows[0]).toMatchObject({
      index: 1,
      direction: "in",
      amountMinor: 15_000_000,
      bin: BIN,
      knp: "710",
      date: "2026-11-02",
    });
    expect(st.rows[1]).toMatchObject({
      index: 2,
      direction: "out",
      amountMinor: 5_000_000,
      bin: SUPPLIER_BIN,
    });
    expect(st.accounts[0]).toMatchObject({ iik: OWN, openingMinor: 10_000_000, closingMinor: 20_000_000 });
    expect(st.rows[0]!.sourceKey).toMatch(/^[0-9a-f]{16}$/);
    expect(st.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
  it("остатки не сходятся — файл не принимается", () => {
    expect(() => parse1CStatement(Buffer.from(statementText({ closing: "199999.99" })))).toThrow(
      /конечный остаток/,
    );
  });
  it("не формат 1С — отказ", () => {
    expect(() => parse1CStatement(Buffer.from("Дата;Сумма\n01.11.2026;100"))).toThrow(/1CClientBankExchange/);
  });
  it("две одинаковые строки — две операции с разными ключами", () => {
    const twice = doc({
      Номер: "9",
      Дата: "04.11.2026",
      Сумма: "10.00",
      ПлательщикСчет: OWN,
      ПолучательСчет: "KZ00BANK",
      ДатаСписано: "04.11.2026",
      НазначениеПлатежа: "Комиссия",
    });
    const text = statementText({ extra: [...twice, ...twice] })
      .replace("ВсегоСписано=50000.00", "ВсегоСписано=50020.00")
      .replace("КонечныйОстаток=200000.00", "КонечныйОстаток=199980.00");
    const st = parse1CStatement(Buffer.from(text));
    const [a, b] = st.rows.slice(2);
    expect(a!.occurrence).toBe(1);
    expect(b!.occurrence).toBe(2);
    expect(a!.sourceKey).not.toBe(b!.sourceKey);
    expect(st.warnings.join(" ")).toMatch(/повтор/);
  });
  it("ключ строки не зависит от назначения платежа (разные выгрузки одной выписки)", () => {
    const a = parse1CStatement(Buffer.from(statementText())).rows[0]!.sourceKey;
    const b = parse1CStatement(
      Buffer.from(statementText().replace("Оплата по счету 7", "ОПЛАТА ПО СЧЁТУ №7")),
    ).rows[0]!.sourceKey;
    expect(a).toBe(b);
  });
});

describe("папка выписок", () => {
  it("файл вне папки и ссылка наружу — отказ", async () => {
    const inbox = mkdtempSync(join(tmpdir(), "inbox-"));
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    writeFileSync(join(outside, "secret.txt"), "x");
    symlinkSync(join(outside, "secret.txt"), join(inbox, "link.txt"));
    await expect(readInboxFile(inbox, join(outside, "secret.txt"))).rejects.toThrow(/вне папки/);
    await expect(readInboxFile(inbox, "link.txt")).rejects.toThrow(/вне папки/);
    await expect(readInboxFile(inbox, "../outside")).rejects.toThrow();
    await expect(readInboxFile(undefined, "a.txt")).rejects.toThrow(/ODATA_BANK_INBOX/);
  });
});

// ─── Разноска без 1С ───

const row = (over: Partial<StatementRow> = {}): StatementRow => ({
  index: 1,
  ownIik: OWN,
  date: "2026-11-02",
  docNumber: "77",
  direction: "in",
  amountMinor: 15_000_000,
  name: "ТОО TRADESPACE",
  bin: BIN,
  purpose: "Оплата",
  ownTransfer: false,
  occurrence: 1,
  sourceKey: "aaaaaaaaaaaaaaaa",
  ...over,
});

const sample = (n: number, contract = CONTRACT) => ({
  set: IN,
  operation: "ОплатаПокупателя",
  contractRefs: [contract],
  doc: { Ref_Key: id(800 + n), Number: String(n), Date: "2026-10-01T09:00:00" },
});

function data(over: Partial<BankData> = {}): BankData {
  return {
    own: new Map([[OWN, { accountRef: BANK_ACC, orgRef: ORG }]]),
    cpByBin: new Map([[BIN, [{ ref: BUYER, name: "ТОО TRADESPACE", bin: BIN }]]]),
    cpByIik: new Map(),
    counterparties: new Map([[BUYER, { ref: BUYER, name: "ТОО TRADESPACE", bin: BIN }]]),
    existing: [],
    byDerivedRef: new Map(),
    contracts: new Map([
      [BUYER, [{ ref: CONTRACT, name: "Договор б/н", kind: "СПокупателем", orgRef: ORG }]],
    ]),
    history: new Map([[`${BUYER}|in`, { samples: [sample(1), sample(2), sample(3)] }]]),
    rules: [],
    published: new Map([
      [IN, { hasContract: true }],
      [OUT, { hasContract: true }],
    ]),
    ...over,
  };
}

const ex = (over: Partial<ExistingDoc>): ExistingDoc => ({
  set: OUT,
  ref: UNPAID_OUT,
  number: "00000000045",
  date: "2026-11-03",
  posted: false,
  paid: false,
  amountMinor: 5_000_000,
  direction: "out",
  orgAccountRef: BANK_ACC,
  marks: [],
  ...over,
});

describe("разноска строки", () => {
  it("согласная история из 3 документов — ready со счетами из образца с тем же договором", () => {
    const p = planRow(row(), data());
    expect(p.status).toBe("ready");
    expect(p).toMatchObject({ documentSet: IN, operation: "ОплатаПокупателя", contract: { ref: CONTRACT } });
    expect(p.accounts?.sampleRef).toBe(id(801));
  });
  it("нет истории — нужно подтверждение и счета; accept + счета → ready", () => {
    const d = data({ history: new Map() });
    const p = planRow(row(), d);
    expect(p.status).toBe("needs_choice");
    expect(p.reasons.join(" ")).toMatch(/settlementAccount/);
    const ok = planRow(row(), d, { row: 1, accept: true, settlementAccount: "1210", advanceAccount: "3510" });
    expect(ok.status).toBe("ready");
  });
  it("образец только с другим договором — счета не берутся", () => {
    const other = id(900);
    const d = data({
      history: new Map([
        [`${BUYER}|in`, { samples: [sample(1, other), sample(2, other), sample(3, other)] }],
      ]),
    });
    const p = planRow(row(), d);
    expect(p.status).toBe("needs_choice");
    expect(p.accounts).toBeUndefined();
  });
  it("несколько подходящих договоров без истории — выбор", () => {
    const d = data({
      history: new Map(),
      contracts: new Map([
        [
          BUYER,
          [
            { ref: CONTRACT, name: "Договор 1", kind: "СПокупателем" },
            { ref: id(901), name: "Договор 2", kind: "СПокупателем" },
          ],
        ],
      ]),
    });
    const p = planRow(row(), d);
    expect(p.status).toBe("needs_choice");
    expect(p.contractOptions).toHaveLength(2);
  });
  it("неоплаченная платёжка с тем же номером — update_existing", () => {
    const p = planRow(
      row({ direction: "out", amountMinor: 5_000_000, docNumber: "45", date: "2026-11-03", bin: undefined }),
      data({ existing: [ex({})] }),
    );
    expect(p.status).toBe("update_existing");
    expect(p.existing?.ref).toBe(UNPAID_OUT);
  });
  it("похожий платёж без номера — вопрос, а не новый документ", () => {
    const p = planRow(
      row({ direction: "out", amountMinor: 5_000_000, docNumber: "", date: "2026-11-04", bin: undefined }),
      data({ existing: [ex({})] }),
    );
    expect(p.status).toBe("needs_choice");
    expect(p.candidates).toHaveLength(1);
  });
  it("две неоплаченные на ту же сумму без совпадения номера — выбор", () => {
    const p = planRow(
      row({ direction: "out", amountMinor: 5_000_000, docNumber: "99", date: "2026-11-03", bin: undefined }),
      data({ existing: [ex({}), ex({ ref: id(731), number: "00000000046" })] }),
    );
    expect(p.status).toBe("needs_choice");
    expect(p.candidates).toHaveLength(2);
  });
  it("метка строки в комментарии — exists", () => {
    const p = planRow(
      row(),
      data({ existing: [ex({ direction: "in", set: IN, marks: ["bank:aaaaaaaaaaaaaaaa"] })] }),
    );
    expect(p.status).toBe("exists");
  });
  it("налоги и взносы по КНП — вручную", () => {
    expect(planRow(row({ direction: "out", knp: "911" }), data()).status).toBe("manual");
  });
  it("перевод между своими счетами и чужой свой счёт — вручную", () => {
    expect(planRow(row({ ownTransfer: true }), data()).status).toBe("manual");
    expect(planRow(row({ ownIik: "KZ00OTHER" }), data()).status).toBe("manual");
  });
  it("два контрагента с одним БИН — выбор", () => {
    const two = [
      { ref: BUYER, name: "A", bin: BIN },
      { ref: id(902), name: "B", bin: BIN },
    ];
    const p = planRow(row(), data({ cpByBin: new Map([[BIN, two]]) }));
    expect(p.status).toBe("needs_choice");
    expect(p.counterpartyOptions).toHaveLength(2);
  });
  it("документ вне ODATA_WRITE_DOCUMENTS — вручную", () => {
    expect(planRow(row(), data({ writeDocuments: [OUT] })).status).toBe("manual");
  });
});

// ─── Сквозной сценарий на подставной 1С ───

type SC = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const sc = (r: CallToolResult) => {
  if (r.isError) throw new Error(JSON.stringify(r.content).slice(0, 600));
  return r.structuredContent as SC;
};

describe("разноска выписки: сквозной сценарий", () => {
  it("разбор → разноска → создание → повторная загрузка не дублирует → проведение", async () => {
    const f = setup();
    const parsed = sc(await f.call("read.bank.parse_statement", { file: "nov.txt" }));
    expect(parsed.rowCount).toBe(2);
    const sha = parsed.sha256 as string;

    const matched = sc(await f.call("read.bank.match_statement", { file: "nov.txt", sha256: sha }));
    expect(matched.rows.map((r: SC) => r.status)).toEqual(["ready", "update_existing"]);

    const args = { file: "nov.txt", sha256: sha, rows: [1, 2] };
    const pre = sc(await f.call("write.bank.create_from_statement", args));
    expect(pre.dryRun).toBe(true);
    expect(pre.summary).toMatchObject({ create: 1, update: 1 });
    expect(f.posts).toHaveLength(0);

    const done = sc(
      await f.call("write.bank.create_from_statement", {
        ...args,
        confirm: true,
        operationId: pre.operationId,
      }),
    );
    expect(done.summary).toMatchObject({ create: 1, update: 1, failed: 0 });
    const created = f.store[IN]!.find((r) => marksIn(r["Комментарий"]).length)!;
    const st = parse1CStatement(Buffer.from(statementText()));
    expect(created["Ref_Key"]).toBe(derivedRef(f.conn.cfg.baseUrl, "bank", st.rows[0]!.sourceKey));
    expect(created).toMatchObject({
      Оплачено: true,
      ДатаВыписки: "2026-11-02T00:00:00",
      Posted: false,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      СуммаДокумента: 150000,
    });
    const line = (created["РасшифровкаПлатежа"] as Row[])[0]!;
    expect(line).toMatchObject({
      ДоговорКонтрагента_Key: CONTRACT,
      СуммаПлатежа: 150000,
      СчетУчетаРасчетовСКонтрагентом_Key: A1210,
      СчетУчетаРасчетовПоАвансам_Key: A3510,
      СтатьяДвиженияДенежныхСредств_Key: CF,
    });
    const out = f.store[OUT]!.find((r) => r["Ref_Key"] === UNPAID_OUT)!;
    expect(out["Оплачено"]).toBe(true);
    expect(out["Комментарий"]).toMatch(/^Оплата поставщику \[src:bank:/);

    // Повтор подтверждения с тем же operationId — без новых POST.
    const posts = f.posts.length;
    const replay = sc(
      await f.call("write.bank.create_from_statement", {
        ...args,
        confirm: true,
        operationId: pre.operationId,
      }),
    );
    expect(f.posts.length).toBe(posts);
    expect(replay.summary.failed).toBe(0);

    // Повторная загрузка той же выписки: всё уже есть.
    const again = sc(await f.call("read.bank.match_statement", { file: "nov.txt", sha256: sha }));
    expect(again.rows.map((r: SC) => r.status)).toEqual(["exists", "exists"]);
    const pre2 = sc(await f.call("write.bank.create_from_statement", args));
    expect(pre2.summary).toMatchObject({ create: 0, update: 0, skipped: 2 });

    // Проведение и сверка сумм.
    const postPre = sc(await f.call("write.bank.post_batch", args));
    expect(postPre.items.map((i: SC) => i.result)).toEqual(["will_post", "will_post"]);
    const posted = sc(await f.call("write.bank.post_batch", { ...args, confirm: true }));
    expect(posted.items.map((i: SC) => i.result)).toEqual(["posted", "posted"]);
    expect(posted.totals.reconciled).toBe(true);
  });

  it("файл изменился после разбора — отказ", async () => {
    const f = setup();
    const res = await f.call("write.bank.create_from_statement", {
      file: "nov.txt",
      sha256: "0".repeat(64),
      rows: [1],
    });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/изменился/);
  });

  it("только чтение: предпросмотр с предупреждением, подтверждение — отказ без записи", async () => {
    const f = setup({ readOnly: true });
    const sha = sc(await f.call("read.bank.parse_statement", { file: "nov.txt" })).sha256 as string;
    const pre = sc(
      await f.call("write.bank.create_from_statement", { file: "nov.txt", sha256: sha, rows: [1] }),
    );
    expect(pre.notes.join(" ")).toMatch(/выключена/);
    const res = sc(
      await f.call("write.bank.create_from_statement", {
        file: "nov.txt",
        sha256: sha,
        rows: [1],
        confirm: true,
        operationId: pre.operationId,
      }),
    );
    expect(res.summary.create).toBe(0);
    expect(f.posts).toHaveLength(0);
  });

  it("правила: сохранить, применить, удалить", async () => {
    const f = setup();
    const rule = {
      match: { direction: "in", bin: BIN },
      set: { contractRef: CONTRACT, settlementAccount: "1210", advanceAccount: "3510" },
    };
    expect(sc(await f.call("write.bank.save_rule", rule)).dryRun).toBe(true);
    const saved = sc(await f.call("write.bank.save_rule", { ...rule, confirm: true }));
    const list = sc(await f.call("read.bank.list_rules", {}));
    expect(list.count).toBe(1);
    const sha = sc(await f.call("read.bank.parse_statement", { file: "nov.txt" })).sha256 as string;
    const m = sc(await f.call("read.bank.match_statement", { file: "nov.txt", sha256: sha, rows: [1] }));
    expect(m.rows[0]).toMatchObject({ status: "ready", rule: saved.rule.id, accounts: { by: "правило" } });
    sc(await f.call("write.bank.delete_rule", { id: saved.rule.id, confirm: true }));
    expect(sc(await f.call("read.bank.list_rules", {})).count).toBe(0);
  });

  it("правило без условий — отказ", async () => {
    const f = setup();
    const res = await f.call("write.bank.save_rule", {
      match: { direction: "in" },
      set: { settlementAccount: "1210" },
    });
    expect(res.isError).toBe(true);
  });
});
