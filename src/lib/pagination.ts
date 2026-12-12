export const PAGE_SIZE = 1000;

interface PageResult<T> {
  data: T[] | null;
  error: { message: string } | null;
  count: number | null;
}

export async function fetchAllPages<T>(
  resourceName: string,
  fetchPage: (from: number, to: number) => PromiseLike<PageResult<unknown>>,
): Promise<T[]> {
  const rows: unknown[] = [];
  let expectedCount: number | null = null;

  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error, count } = await fetchPage(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    if (count === null) {
      throw new Error(`Could not verify the exact row count for ${resourceName}.`);
    }
    if (expectedCount !== null && count !== expectedCount) {
      throw new Error(
        `The exact row count for ${resourceName} changed while loading (${expectedCount} to ${count}).`,
      );
    }
    expectedCount = count;

    const pageRows = data ?? [];
    rows.push(...pageRows);
    if (pageRows.length < PAGE_SIZE) break;
  }

  if (rows.length !== expectedCount) {
    throw new Error(
      `Incomplete load for ${resourceName}: received ${rows.length} of ${expectedCount} rows.`,
    );
  }
  return rows as T[];
}
