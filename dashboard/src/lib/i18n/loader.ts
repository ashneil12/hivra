import type { Locale } from "../i18n-core";
import { EN_MARKETING_COPY } from "./en";
import { mergeCopy, type BaseMarketingCopy } from "./merge";

const enCopy = EN_MARKETING_COPY as unknown as BaseMarketingCopy;
const copyCache = new Map<Locale, BaseMarketingCopy>([["en", enCopy]]);

export function getCachedLocaleCopy(locale: Locale): BaseMarketingCopy | null {
  return copyCache.get(locale) ?? null;
}

export async function loadLocaleCopy(locale: Locale): Promise<BaseMarketingCopy> {
  const cached = copyCache.get(locale);
  if (cached) return cached;

  let resolved: BaseMarketingCopy;
  switch (locale) {
    case "zh-CN": {
      const mod = await import("./locales/zh-CN");
      resolved = mod.ZH_CN_MARKETING_COPY;
      break;
    }
    case "es": {
      const mod = await import("./locales/es");
      resolved = mergeCopy<BaseMarketingCopy>(enCopy, mod.ES_OVERRIDES);
      break;
    }
    case "pt-BR": {
      const mod = await import("./locales/pt-BR");
      resolved = mergeCopy<BaseMarketingCopy>(enCopy, mod.PT_BR_OVERRIDES);
      break;
    }
    case "fr": {
      const mod = await import("./locales/fr");
      resolved = mergeCopy<BaseMarketingCopy>(enCopy, mod.FR_OVERRIDES);
      break;
    }
    case "de": {
      const mod = await import("./locales/de");
      resolved = mergeCopy<BaseMarketingCopy>(enCopy, mod.DE_OVERRIDES);
      break;
    }
    case "ja": {
      const mod = await import("./locales/ja");
      resolved = mergeCopy<BaseMarketingCopy>(enCopy, mod.JA_OVERRIDES);
      break;
    }
    case "ko": {
      const mod = await import("./locales/ko");
      resolved = mergeCopy<BaseMarketingCopy>(enCopy, mod.KO_OVERRIDES);
      break;
    }
    default:
      resolved = enCopy;
      break;
  }

  copyCache.set(locale, resolved);
  return resolved;
}
