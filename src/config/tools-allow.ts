/**
 * TOOLS_ALLOW (stdio): точный список инструментов, которые видит клиент, — через запятую. Не задан — все.
 * Незарегистрированный инструмент недоступен и через шлюз meta.call_tool (он вызывает тот же реестр).
 * Шлюз (meta.list_tools и meta.call_tool) регистрируется, только если в списке есть meta.list_tools.
 * Неизвестное имя — ошибка старта: опечатка не должна молча оставить инструмент выключенным.
 */

export function toolAllowList(env: Record<string, string | undefined>): Set<string> | undefined {
  const raw = env.TOOLS_ALLOW?.trim();
  if (!raw) return undefined;
  const names = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const bad = names.filter((n) => !/^(read|write|meta)\.[a-z_]+(\.[a-z_]+)?$/.test(n));
  if (bad.length) throw new Error(`TOOLS_ALLOW: некорректные имена инструментов: ${bad.join(", ")}`);
  return new Set(names);
}

/**
 * Фильтр для createServer и проверка после регистрации: каждое имя из списка должно встретиться среди
 * инструментов сервера. write.operation.status добавляется сам, если разрешён хоть один инструмент записи —
 * без него нельзя сверить операцию с неизвестным исходом.
 */
export function allowFilter(allow: Set<string>): {
  filter: (name: string) => boolean;
  assertAllKnown: () => void;
} {
  const seen = new Set<string>();
  const hasWrite = [...allow].some((n) => n.startsWith("write."));
  const allowed = (name: string) =>
    allow.has(name) ||
    (hasWrite && name === "write.operation.status") ||
    (name === "meta.call_tool" && allow.has("meta.list_tools"));
  return {
    filter: (name) => {
      seen.add(name);
      return allowed(name);
    },
    assertAllKnown: () => {
      // Шлюз регистрируется в обход фильтра: meta.call_tool известен, если проверялся meta.list_tools.
      if (seen.has("meta.list_tools")) seen.add("meta.call_tool");
      const unknown = [...allow].filter((n) => !seen.has(n));
      if (unknown.length) throw new Error(`TOOLS_ALLOW: таких инструментов нет: ${unknown.join(", ")}`);
    },
  };
}
