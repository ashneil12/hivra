export {
  DEFAULT_LOCALE,
  LOCALE_COOKIE_NAME,
  LOCALE_LABELS,
  SUPPORTED_LOCALES,
  type Locale,
  normalizeLocale,
  resolveRequestLocale,
  resolveAcceptLanguageLocale,
  localeToHtmlLang,
  appendWebUILocaleSearchParams,
} from "./i18n-core";

import type { Locale } from "./i18n-core";
import { EN_MARKETING_COPY } from "./i18n/en";
import { mergeCopy, type BaseMarketingCopy } from "./i18n/merge";
import { ZH_CN_MARKETING_COPY } from "./i18n/locales/zh-CN";
import { ES_OVERRIDES } from "./i18n/locales/es";
import { PT_BR_OVERRIDES } from "./i18n/locales/pt-BR";
import { FR_OVERRIDES } from "./i18n/locales/fr";
import { DE_OVERRIDES } from "./i18n/locales/de";
import { JA_OVERRIDES } from "./i18n/locales/ja";
import { KO_OVERRIDES } from "./i18n/locales/ko";

const enCopy = EN_MARKETING_COPY as unknown as BaseMarketingCopy;

export const MARKETING_COPY: Record<Locale, BaseMarketingCopy> = {
  en: enCopy,
  "zh-CN": ZH_CN_MARKETING_COPY,
  es: mergeCopy<BaseMarketingCopy>(enCopy, ES_OVERRIDES),
  "pt-BR": mergeCopy<BaseMarketingCopy>(enCopy, PT_BR_OVERRIDES),
  fr: mergeCopy<BaseMarketingCopy>(enCopy, FR_OVERRIDES),
  de: mergeCopy<BaseMarketingCopy>(enCopy, DE_OVERRIDES),
  ja: mergeCopy<BaseMarketingCopy>(enCopy, JA_OVERRIDES),
  ko: mergeCopy<BaseMarketingCopy>(enCopy, KO_OVERRIDES),
};
