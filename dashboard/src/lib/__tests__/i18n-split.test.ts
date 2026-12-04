import fs from "node:fs";
import path from "node:path";
import { loadLocaleCopy } from "@/lib/i18n/loader";
import { MARKETING_COPY } from "@/lib/i18n";

describe("i18n bundle splitting", () => {
  it("keeps i18n-core free of MARKETING_COPY dictionaries", () => {
    const core = fs.readFileSync(path.join(__dirname, "..", "i18n-core.ts"), "utf8");
    expect(core).not.toContain("MARKETING_COPY");
    expect(core).not.toContain("LOCALE_COPY_OVERRIDES");
  });

  it("lazy-loads non-English locale copy matching MARKETING_COPY", async () => {
    const esCopy = await loadLocaleCopy("es");
    expect(esCopy).toEqual(MARKETING_COPY.es);
    const zhCopy = await loadLocaleCopy("zh-CN");
    expect(zhCopy).toEqual(MARKETING_COPY["zh-CN"]);
  });
});
