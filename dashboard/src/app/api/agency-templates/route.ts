import { readFile } from "node:fs/promises";
import path from "node:path";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { buildAgencyTemplates, type AgentTemplate, type RawAgencyTemplate } from "@/data/agency-templates";

const TEMPLATES_CACHE_CONTROL = "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800";

// The templates JSON ships with the bundle and never changes at runtime
// (it's a static asset), so we read+parse+normalize it ONCE on first
// request and cache both full and summary projections in module scope.
let cachedTemplates: AgentTemplate[] | null = null;
let cachedSummaries: AgentTemplate[] | null = null;
let cachedById: Map<string, AgentTemplate> | null = null;
let cachedTemplatesPromise: Promise<AgentTemplate[]> | null = null;

async function loadTemplates(): Promise<AgentTemplate[]> {
  if (cachedTemplates) return cachedTemplates;
  if (cachedTemplatesPromise) return cachedTemplatesPromise;

  const templatesPath = path.join(process.cwd(), "src/data/agency-templates.json");
  cachedTemplatesPromise = (async () => {
    const raw = await readFile(templatesPath, "utf8");
    const parsed = JSON.parse(raw) as RawAgencyTemplate[];
    const built = buildAgencyTemplates(parsed);
    cachedTemplates = built;
    cachedSummaries = built.map((t) => ({ ...t, prompt: "" }));
    cachedById = new Map(built.map((t) => [t.id, t]));
    return built;
  })();

  try {
    return await cachedTemplatesPromise;
  } finally {
    if (!cachedTemplates) cachedTemplatesPromise = null;
  }
}

export async function GET(request?: Request) {
  try {
    const templates = await loadTemplates();
    const url = request?.url ? new URL(request.url) : null;
    const requestedId = url?.searchParams.get("id");
    const summaryMode = url?.searchParams.get("summary") === "true";

    if (requestedId) {
      const found = cachedById?.get(requestedId) ?? templates.find((t) => t.id === requestedId);
      if (!found) {
        return apiError("Template not found", 404);
      }
      const res = apiSuccess(found);
      res.headers.set("Cache-Control", TEMPLATES_CACHE_CONTROL);
      return res;
    }

    const payload = summaryMode && cachedSummaries ? cachedSummaries : templates;
    const res = apiSuccess(payload);
    res.headers.set("Cache-Control", TEMPLATES_CACHE_CONTROL);
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}
