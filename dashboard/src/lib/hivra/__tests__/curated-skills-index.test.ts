/** @jest-environment node */

import type { CuratedSkillEntry } from "@/data/curated-skills";
import {
  buildCuratedSkillsByCategory,
  buildCuratedSkillsMap,
} from "../curated-skills-index";

const FIXTURE_SKILLS: CuratedSkillEntry[] = [
  {
    id: "bankr-a",
    name: "Bankr A",
    description: "First bankr skill",
    identifier: "BankrBot/skills/a",
    source: "github",
    trust: "trusted",
    category: "bankr",
    content: "---\nname: a\n---\n# A",
  },
  {
    id: "sec-1pw",
    name: "1Password",
    description: "Secrets helper",
    identifier: "official/security/1password",
    source: "official",
    trust: "builtin",
    category: "security",
    content: "---\nname: 1password\n---\n# 1Password",
  },
  {
    id: "bankr-b",
    name: "Bankr B",
    description: "Second bankr skill",
    identifier: "BankrBot/skills/b",
    source: "github",
    trust: "trusted",
    category: "bankr",
    content: "---\nname: b\n---\n# B",
  },
];

describe("buildCuratedSkillsMap / buildCuratedSkillsByCategory", () => {
  it("indexes skills by id in O(1)", () => {
    const byId = buildCuratedSkillsMap(FIXTURE_SKILLS);
    expect(byId.size).toBe(3);
    expect(byId.get("sec-1pw")?.name).toBe("1Password");
    expect(byId.get("missing")).toBeUndefined();
  });

  it("groups skills by category preserving catalog order", () => {
    const byCat = buildCuratedSkillsByCategory(FIXTURE_SKILLS);
    expect(byCat.get("bankr")?.map((s) => s.id)).toEqual(["bankr-a", "bankr-b"]);
    expect(byCat.get("security")?.map((s) => s.id)).toEqual(["sec-1pw"]);
    expect(byCat.get("unknown")).toBeUndefined();
  });
});

describe("lazy curated-skills loader", () => {
  afterEach(() => {
    jest.resetModules();
    jest.dontMock("@/data/curated-skills");
  });

  it("does not evaluate @/data/curated-skills on module import, then caches once loaded", async () => {
    let evaluatedCount = 0;
    jest.resetModules();
    jest.doMock("@/data/curated-skills", () => {
      evaluatedCount += 1;
      return { CURATED_SKILLS: FIXTURE_SKILLS };
    });

    const indexMod = await import("../curated-skills-index");
    expect(evaluatedCount).toBe(0);

    const skill = await indexMod.findCuratedSkillById("sec-1pw");
    expect(evaluatedCount).toBe(1);
    expect(skill?.name).toBe("1Password");

    const map1 = await indexMod.getCuratedSkillsMap();
    const map2 = await indexMod.getCuratedSkillsMap();
    expect(map1).toBe(map2);
    expect(evaluatedCount).toBe(1);

    const bankr = await indexMod.getCuratedSkillsByCategory("bankr");
    expect(bankr.map((s) => s.id)).toEqual(["bankr-a", "bankr-b"]);
    expect(await indexMod.getCuratedSkillsByCategory("nonexistent")).toEqual([]);
    expect(evaluatedCount).toBe(1);
  });
});
