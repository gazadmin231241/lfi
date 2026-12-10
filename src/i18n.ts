import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

import { runArrowMenu } from "./arrow-menu.js";

export type Language = "en" | "ru";

export const localize = (
  language: Language,
  english: string,
  russian: string,
): string => (language === "ru" ? russian : english);

/**
 * Picks the Russian noun form matching `count`, per the standard one/few/many
 * agreement rule (with the 11–14 exception): `one` for 1, 21, 101…; `few` for
 * 2–4, 22–24, 102–104…; `many` for 0, 5–20, 25–30, 111–114…
 */
export const pluralizeRu = (
  count: number,
  one: string,
  few: string,
  many: string,
): string => {
  const tens = count % 100;
  const units = count % 10;
  if (tens >= 11 && tens <= 14) return many;
  if (units === 1) return one;
  if (units >= 2 && units <= 4) return few;
  return many;
};

const globalConfigPath = join(
  process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
  "lfi",
  "config.json",
);

export const detectLanguage = (): Language =>
  /^(ru|uk|be)/iu.test(process.env.LANG ?? "") ? "ru" : "en";

export const loadLanguage = async (): Promise<Language | undefined> => {
  try {
    const parsed: unknown = JSON.parse(await readFile(globalConfigPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const language = Reflect.get(parsed, "language");
    return language === "en" || language === "ru" ? language : undefined;
  } catch {
    return undefined;
  }
};

export const saveLanguage = async (language: Language): Promise<void> => {
  await mkdir(dirname(globalConfigPath), { recursive: true });
  await writeFile(globalConfigPath, `${JSON.stringify({ language }, null, 2)}\n`);
};

export const resolveLanguage = async (
  requested?: string,
  interactive = process.stdin.isTTY === true,
  askAgain = false,
  persist = true,
): Promise<Language> => {
  if (requested === "en" || requested === "ru") {
    if (persist) await saveLanguage(requested);
    return requested;
  }
  const stored = await loadLanguage();
  if (stored && !askAgain) return stored;
  if (!interactive) return detectLanguage();
  const language = await chooseLanguage(stored ?? detectLanguage());
  if (persist) await saveLanguage(language);
  return language;
};

/**
 * Arrow-key language picker, mirroring the model picker's interaction.
 * Returns `current` when the user cancels.
 */
export const chooseLanguage = async (
  current: Language,
): Promise<Language> => {
  const options = [
    { value: "en" as Language, label: "English" },
    { value: "ru" as Language, label: "Русский" },
  ];
  const chosen = await runArrowMenu({
    title: "Choose language / Выберите язык (Enter — select, Esc — keep current)",
    options,
    initialCursor: options.findIndex((option) => option.value === current),
  });
  return chosen ?? current;
};

const messages = {
  en: {
    initialized: "LFI initialized.",
    updated: "LFI project is up to date.",
    alreadyInitialized: "LFI is already initialized in this project.",
    noConfig: "No .lfi/config.env found. Run `lfi init` first.",
    noIssues: "No runnable issues found.",
    stage: "Stage",
    completed: "Completed",
    failed: "Failed",
  },
  ru: {
    initialized: "LFI инициализирован.",
    updated: "Проект LFI приведён к актуальному состоянию.",
    alreadyInitialized: "LFI уже инициализирован в этом проекте.",
    noConfig: "Файл .lfi/config.env не найден. Сначала выполните `lfi init`.",
    noIssues: "Нет доступных для выполнения задач.",
    stage: "Этап",
    completed: "Завершено",
    failed: "Ошибка",
  },
} as const;

export const t = (language: Language, key: keyof (typeof messages)["en"]): string =>
  messages[language][key];
