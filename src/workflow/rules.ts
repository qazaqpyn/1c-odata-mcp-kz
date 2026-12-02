import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { InputError } from "../errors.js";
import type { StatementRow } from "../bank/types.js";

/**
 * Правила разноски выписки для одной базы: «если … то …». Хранятся в локальном файле (не в 1С), по файлу на базу.
 * Правило — структура, а не текст: модель переводит фразу бухгалтера в правило, инструмент показывает его и
 * сохраняет только после подтверждения. Текст из выписки правила не создаёт и не выбирает.
 */

export const BANK_DOCUMENTS = [
  "Document_ПлатежноеПоручениеВходящее",
  "Document_ПлатежноеПоручениеИсходящее",
  "Document_ПлатежныйОрдерПоступлениеДенежныхСредств",
  "Document_ПлатежныйОрдерСписаниеДенежныхСредств",
] as const;

const GUID = z
  .string()
  .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/);
const accountCode = z.string().regex(/^\d{4}(\.\d+)?Н?$/, "код счёта Типового плана, напр. 1210");

export const ruleMatchSchema = z
  .object({
    direction: z.enum(["in", "out"]).optional(),
    bin: z
      .string()
      .regex(/^\d{12}$/)
      .optional(),
    iik: z.string().min(8).max(34).optional(),
    purposeContains: z.string().min(3).max(200).optional(),
    knp: z
      .string()
      .regex(/^\d{3}$/)
      .optional(),
  })
  .strict()
  .refine((m) => m.bin || m.iik || m.purposeContains || m.knp, {
    message: "Правило должно сужать выбор: укажите bin, iik, purposeContains или knp.",
  });

export const ruleSetSchema = z
  .object({
    counterpartyRef: GUID.optional(),
    documentSet: z.enum(BANK_DOCUMENTS).optional(),
    operation: z.string().min(3).max(100).optional(),
    contractRef: GUID.optional(),
    settlementAccount: accountCode.optional(),
    advanceAccount: accountCode.optional(),
    cashflowItemRef: GUID.optional(),
  })
  .strict()
  .refine((s) => Object.keys(s).length > 0, { message: "Правило должно что-то задавать." });

export const ruleSchema = z.object({
  id: z.string(),
  match: ruleMatchSchema,
  set: ruleSetSchema,
  note: z.string().max(500).optional(),
  createdAt: z.string(),
});
export type BankRule = z.infer<typeof ruleSchema>;

const fileSchema = z.object({ version: z.literal(1), database: z.string(), rules: z.array(ruleSchema) });

export class RuleStore {
  private readonly file: string;
  constructor(
    private readonly dir: string,
    private readonly database: string,
    baseUrl: string,
  ) {
    const ns = createHash("sha256").update(`${database}\n${baseUrl}`).digest("hex").slice(0, 24);
    this.file = join(dir, `bank-rules-${ns}.json`);
  }

  async list(): Promise<BankRule[]> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const parsed = fileSchema.safeParse(JSON.parse(raw));
    if (!parsed.success)
      throw new InputError(`Файл правил ${this.file} повреждён: ${parsed.error.issues[0]?.message ?? ""}.`);
    return parsed.data.rules;
  }

  private async write(rules: BankRule[]): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify({ version: 1, database: this.database, rules }, null, 2), {
      mode: 0o600,
      flag: "wx",
    });
    await rename(tmp, this.file);
  }

  async add(rule: Omit<BankRule, "id" | "createdAt">): Promise<BankRule> {
    const rules = await this.list();
    const same = rules.find((r) => JSON.stringify(r.match) === JSON.stringify(rule.match));
    if (same)
      throw new InputError(
        `Правило с такими же условиями уже есть (id ${same.id}). Удалите его или измените условия.`,
      );
    const full: BankRule = { ...rule, id: randomUUID(), createdAt: new Date().toISOString() };
    await this.write([...rules, full]);
    return full;
  }

  async remove(id: string): Promise<boolean> {
    const rules = await this.list();
    const next = rules.filter((r) => r.id !== id);
    if (next.length === rules.length) return false;
    await this.write(next);
    return true;
  }
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ");

/** Условий в правиле — чем больше, тем правило точнее. */
const specificity = (r: BankRule) => Object.values(r.match).filter((v) => v !== undefined).length;

export function ruleMatches(rule: BankRule, row: StatementRow): boolean {
  const m = rule.match;
  if (m.direction && m.direction !== row.direction) return false;
  if (m.bin && m.bin !== row.bin) return false;
  if (m.iik && m.iik.replace(/\s+/g, "").toUpperCase() !== (row.iik ?? "")) return false;
  if (m.knp && m.knp !== row.knp) return false;
  if (m.purposeContains && !norm(row.purpose).includes(norm(m.purposeContains))) return false;
  return true;
}

/**
 * Правило для строки: самое точное из подошедших. Два одинаково точных с разными действиями — конфликт:
 * решает человек.
 */
export function pickRule(
  rules: readonly BankRule[],
  row: StatementRow,
): { rule?: BankRule; conflict?: BankRule[] } {
  const hits = rules.filter((r) => ruleMatches(r, row));
  if (!hits.length) return {};
  const top = Math.max(...hits.map(specificity));
  const best = hits.filter((r) => specificity(r) === top);
  const distinct = new Set(best.map((r) => JSON.stringify(r.set)));
  return distinct.size === 1 ? { rule: best[0]! } : { conflict: best };
}
