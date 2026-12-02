import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { InputError } from "../errors.js";
import { isInside } from "../print/save.js";

/** Больше выписка за месяц не бывает; защищает память процесса от случайного большого файла. */
export const MAX_STATEMENT_BYTES = 10 * 1024 * 1024;

/**
 * Файл выписки — только из папки ODATA_BANK_INBOX: модель передаёт имя, а не произвольный путь. Ссылки
 * раскрываются до проверки (realpath), поэтому символическая ссылка наружу папки не пройдёт.
 */
export async function readInboxFile(
  inbox: string | undefined,
  name: string,
): Promise<{ path: string; data: Buffer }> {
  if (!inbox)
    throw new InputError(
      "Папка выписок не задана: укажите ODATA_BANK_INBOX в настройках сервера и положите туда файл выписки.",
    );
  let root: string;
  try {
    root = await realpath(inbox);
  } catch {
    throw new InputError(`Папка выписок ODATA_BANK_INBOX не найдена: ${inbox}.`);
  }
  const candidate = isAbsolute(name) ? name : join(root, name);
  let target: string;
  try {
    target = await realpath(candidate);
  } catch {
    throw new InputError(`Файл «${name}» не найден в папке выписок.`);
  }
  if (!isInside(root, target) || target === root)
    throw new InputError(`Файл «${name}» вне папки выписок ODATA_BANK_INBOX — такие файлы не читаются.`);
  const st = await stat(target);
  if (!st.isFile()) throw new InputError(`«${name}» — не файл.`);
  if (st.size > MAX_STATEMENT_BYTES)
    throw new InputError(
      `Файл «${name}» больше ${MAX_STATEMENT_BYTES / 1024 / 1024} МБ — это не похоже на выписку.`,
    );
  return { path: target, data: await readFile(target) };
}
