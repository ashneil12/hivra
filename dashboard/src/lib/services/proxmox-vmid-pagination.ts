export type PagedSupabaseQuery<T> = Promise<{
  data: T[] | null;
  error: { message?: string } | null;
}> & {
  range?: (from: number, to: number) => Promise<{
    data: T[] | null;
    error: { message?: string } | null;
  }>;
};

export async function fetchAllSupabasePages<T>(
  buildQuery: () => PagedSupabaseQuery<T>,
  pageSize = 1000,
  maxRows = 50_000,
): Promise<{ data: T[]; error: { message?: string } | null }> {
  const all: T[] = [];
  for (let offset = 0; offset < maxRows; offset += pageSize) {
    const query = buildQuery();
    const hasRange = typeof query.range === "function";
    const { data, error } = await (hasRange ? query.range!(offset, offset + pageSize - 1) : query);
    if (error) return { data: all, error };
    const batch = data ?? [];
    all.push(...batch);
    if (!hasRange || batch.length < pageSize) break;
  }
  return { data: all, error: null };
}
