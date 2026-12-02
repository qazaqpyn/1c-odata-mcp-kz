import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config/env.js";
import { allowFilter, toolAllowList } from "../src/config/tools-allow.js";
import { createServer } from "../src/mcp/server.js";
import { preflightTool } from "../src/tools/capabilities.js";

const BASE = {
  ODATA_BASE_URL: "https://h/b/odata/standard.odata/",
  ODATA_USERNAME: "u",
  ODATA_PASSWORD: "p",
};

describe("Фаза 0: по умолчанию только чтение", () => {
  it("READ_ONLY не задан — readOnly=true", () => {
    expect(parseConfig(BASE).behavior.readOnly).toBe(true);
  });
  it("READ_ONLY=false — запись возможна (флаг базы отдельно)", () => {
    expect(parseConfig({ ...BASE, READ_ONLY: "false" }).behavior.readOnly).toBe(false);
  });
});

describe("TOOLS_ALLOW", () => {
  it("не задан — без фильтра", () => {
    expect(toolAllowList({})).toBeUndefined();
    expect(toolAllowList({ TOOLS_ALLOW: "  " })).toBeUndefined();
  });
  it("разбирает список и отвергает мусор", () => {
    expect([
      ...toolAllowList({ TOOLS_ALLOW: "read.system.health_check, read.bank.parse_statement" })!,
    ]).toEqual(["read.system.health_check", "read.bank.parse_statement"]);
    expect(() => toolAllowList({ TOOLS_ALLOW: "rm -rf" })).toThrow(/некорректные/);
  });
  it("регистрирует только разрешённые; write.operation.status — вместе с записью", () => {
    const allow = toolAllowList({ TOOLS_ALLOW: "read.system.health_check,write.document.post_document" })!;
    const f = allowFilter(allow);
    const server = createServer({ db: () => ({}) } as never, { toolFilter: f.filter });
    f.assertAllKnown();
    const names = Object.keys((server as unknown as { _registeredTools: object })._registeredTools).sort();
    expect(names).toEqual([
      "read.system.health_check",
      "write.document.post_document",
      "write.operation.status",
    ]);
  });
  it("неизвестное имя — ошибка старта", () => {
    const f = allowFilter(toolAllowList({ TOOLS_ALLOW: "read.system.no_such_tool" })!);
    createServer({ db: () => ({}) } as never, { toolFilter: f.filter });
    expect(() => f.assertAllKnown()).toThrow(/таких инструментов нет: read\.system\.no_such_tool/);
  });
  it("шлюз — только вместе с meta.list_tools", () => {
    const f = allowFilter(toolAllowList({ TOOLS_ALLOW: "meta.list_tools,meta.call_tool" })!);
    const server = createServer({ db: () => ({}) } as never, { toolFilter: f.filter });
    f.assertAllKnown();
    const names = Object.keys((server as unknown as { _registeredTools: object })._registeredTools).sort();
    expect(names).toEqual(["meta.call_tool", "meta.list_tools"]);
  });
});

describe("ODATA_WRITE_DOCUMENTS", () => {
  it("разбирается в список с префиксом Document_", () => {
    const b = parseConfig({
      ...BASE,
      ODATA_WRITE_DOCUMENTS: "ПлатежноеПоручениеВходящее, Document_ПлатежноеПоручениеИсходящее",
    }).behavior;
    expect(b.writeDocuments).toEqual([
      "Document_ПлатежноеПоручениеВходящее",
      "Document_ПлатежноеПоручениеИсходящее",
    ]);
    expect(parseConfig(BASE).behavior.writeDocuments).toBeUndefined();
  });

  const kzCtx = (writeDocuments?: string[]) => {
    const conn = {
      cfg: { name: "default", writable: true },
      behavior: { readOnly: false, writeDocuments },
      getMetadata: async () => ({ entities: new Map([["ChartOfAccounts_Типовой", { properties: [] }]]) }),
    };
    return { db: () => conn } as never;
  };

  it("документ вне списка — отказ для create/post/update_entity", async () => {
    const ctx = kzCtx(["Document_ПлатежноеПоручениеВходящее"]);
    await expect(
      preflightTool(ctx, "write.document.create_document", { entitySet: "Document_ЗакрытиеМесяца" }),
    ).rejects.toThrow(/ODATA_WRITE_DOCUMENTS/);
    await expect(
      preflightTool(ctx, "write.document.post_document", { entitySet: "Document_ЗакрытиеМесяца" }),
    ).rejects.toThrow(/ODATA_WRITE_DOCUMENTS/);
    await expect(
      preflightTool(ctx, "write.entity.update_entity", {
        entitySet: "Document_ЗакрытиеМесяца",
        fields: { Комментарий: "x" },
      }),
    ).rejects.toThrow(/ODATA_WRITE_DOCUMENTS/);
  });
  it("документ из списка и без списка — пропускается", async () => {
    await expect(
      preflightTool(kzCtx(["Document_ПлатежноеПоручениеВходящее"]), "write.document.create_document", {
        entitySet: "Document_ПлатежноеПоручениеВходящее",
      }),
    ).resolves.toBeUndefined();
    await expect(
      preflightTool(kzCtx(), "write.document.create_document", { entitySet: "Document_ЗакрытиеМесяца" }),
    ).resolves.toBeUndefined();
  });
});
