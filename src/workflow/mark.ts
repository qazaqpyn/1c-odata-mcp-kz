import { subOperationId } from "../tools/quick-invoice.js";

/**
 * Метка источника в «Комментарий» документа: «[src:bank:<ключ строки>]». По ней повторная загрузка той же
 * выписки находит уже созданные документы — на любом компьютере, не только через локальный журнал записи.
 * Метку видно в 1С; пользователь может её стереть — поэтому вторая защита — детерминированный Ref_Key ниже.
 */
export type SourceKind = "bank" | "esf";

export const sourceMark = (kind: SourceKind, key: string): string => `[src:${kind}:${key}]`;

const MARK_RE = /\[src:(bank|esf):([0-9a-z-]{8,64})\]/gi;

/** Все метки в тексте комментария. */
export function marksIn(text: unknown): string[] {
  if (typeof text !== "string") return [];
  return [...text.matchAll(MARK_RE)].map((m) => `${m[1]!.toLowerCase()}:${m[2]!.toLowerCase()}`);
}

/** Комментарий с меткой: прежний текст сохраняется, метка добавляется один раз. */
export function withMark(comment: string | undefined, kind: SourceKind, key: string): string {
  const mark = sourceMark(kind, key);
  const base = (comment ?? "").trim();
  if (base.includes(mark)) return base;
  return base ? `${base} ${mark}` : mark;
}

/**
 * Ref_Key документа, выведенный из источника (база + вид + ключ строки). Повторное создание того же документа
 * с той же ссылкой 1С отвергнет по уникальности ссылки — защита от дубля и при двух клиентах сразу.
 * ДОПУЩЕНИЕ: 1С принимает ссылку не версии 1 (проверить на тестовой базе). Такие ссылки не «датируются»:
 * read.audit.get_document_history не выведет для них refCreatedAt.
 */
export function derivedRef(baseUrl: string, kind: SourceKind, key: string): string {
  return subOperationId(`${baseUrl}\n${kind}`, key);
}
