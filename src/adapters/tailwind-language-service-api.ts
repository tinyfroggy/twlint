import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

type LanguageService = {
  createState: (state: unknown) => any;
  doValidate: (state: any, document: unknown, kinds: string[]) => Promise<any>;
  getDefaultTailwindSettings: () => any;
};

let loaded: LanguageService | undefined;

/** Load the language service lazily so metadata commands never pay for it. */
function languageService(): LanguageService {
  if (!loaded) {
    loaded = require("@tailwindcss/language-service") as LanguageService;
  }
  return loaded;
}

export function createState(state: unknown): any {
  return languageService().createState(state);
}

export function doValidate(state: any, document: unknown, kinds: string[]): Promise<any> {
  return languageService().doValidate(state, document, kinds);
}

export function getDefaultTailwindSettings(): any {
  return languageService().getDefaultTailwindSettings();
}
