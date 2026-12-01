// Deterministic local semantic trigram+token embedding (`local-trigram-v1`)
// with optional remote OpenAI-compatible embedding endpoint when configured.

export const EMBEDDING_DIMS = 64;
export const LOCAL_EMBEDDING_MODEL = "local-trigram-v1";

function fnv1aHash(str: string, seed = 2166136261): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function l2Normalize(vec: number[]): number[] {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    normSq += vec[i] * vec[i];
  }
  if (normSq <= 0) return vec;
  const inv = 1 / Math.sqrt(normSq);
  return vec.map((v) => Math.round(v * inv * 1e6) / 1e6);
}

function computeLocalTrigramEmbedding(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIMS).fill(0);
  const normalized = text
    .toLowerCase()
    .replace(/[^a-z0-9\s/_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!normalized) return vec;

  const tokens = normalized.split(" ").filter((t) => t.length >= 2);
  for (const token of tokens) {
    // Whole-token projection (higher weight)
    const tokHash = fnv1aHash(`tok:${token}`);
    const tokIdx = tokHash % EMBEDDING_DIMS;
    const tokSign = (tokHash & 1) === 0 ? 1 : -1;
    vec[tokIdx] += tokSign * 2.0;

    // Secondary hash projection for collision resilience
    const tokHash2 = fnv1aHash(`tok2:${token}`, 0x811c9dc5 ^ 0x9e3779b9);
    const tokIdx2 = tokHash2 % EMBEDDING_DIMS;
    const tokSign2 = (tokHash2 & 1) === 0 ? 1 : -1;
    vec[tokIdx2] += tokSign2 * 1.0;

    // Character trigrams capture morphological / prefix-suffix similarity
    const padded = `^${token}$`;
    for (let i = 0; i <= padded.length - 3; i += 1) {
      const tri = padded.slice(i, i + 3);
      const triHash = fnv1aHash(`tri:${tri}`);
      const triIdx = triHash % EMBEDDING_DIMS;
      const triSign = (triHash & 1) === 0 ? 1 : -1;
      vec[triIdx] += triSign * 0.5;
    }
  }

  return l2Normalize(vec);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = Number.isFinite(a[i]) ? a[i] : 0;
    const bv = Number.isFinite(b[i]) ? b[i] : 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export async function generateTextEmbedding(
  text: string
): Promise<{ model: string; vector: number[] }> {
  const input = typeof text === "string" ? text.trim() : "";
  const apiKey = process.env.HIVRA_BRAIN_EMBEDDING_API_KEY?.trim();
  const apiUrl = process.env.HIVRA_BRAIN_EMBEDDING_URL?.trim();
  const remoteModel = process.env.HIVRA_BRAIN_EMBEDDING_MODEL?.trim() || "text-embedding-3-small";

  if (apiKey && apiUrl && input.length > 0) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);
      try {
        const res = await fetch(apiUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: remoteModel,
            input: input.slice(0, 8000),
          }),
          signal: controller.signal,
        });
        if (res.ok) {
          const json = (await res.json()) as {
            model?: string;
            data?: Array<{ embedding?: number[] }>;
          };
          const embedding = json?.data?.[0]?.embedding;
          if (
            Array.isArray(embedding) &&
            embedding.length > 0 &&
            embedding.length <= 4096 &&
            embedding.every((n) => typeof n === "number" && Number.isFinite(n))
          ) {
            return {
              model: typeof json.model === "string" && json.model ? json.model : remoteModel,
              vector: l2Normalize(embedding),
            };
          }
        }
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      // Fall back to deterministic local embedding when remote endpoint is unreachable.
    }
  }

  return {
    model: LOCAL_EMBEDDING_MODEL,
    vector: computeLocalTrigramEmbedding(input),
  };
}
