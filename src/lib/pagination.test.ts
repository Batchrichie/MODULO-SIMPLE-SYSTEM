import { describe, expect, it, vi } from 'vitest';
import { fetchAllPages, PAGE_SIZE } from './pagination';

type Page = { data: unknown[] | null; error: { message: string } | null; count: number | null };

function makeFetcher(pages: Page[], counts?: number[]) {
  let call = 0;
  return vi.fn((_from: number, _to: number) => {
    const index = call++;
    const page = pages[Math.min(index, pages.length - 1)];
    const count = counts ? counts[index] ?? counts[counts.length - 1] : page.count;
    return Promise.resolve({ data: page.data, error: page.error, count });
  });
}

describe('fetchAllPages', () => {
  it('returns rows from a single page', async () => {
    const fetchPage = makeFetcher([{ data: [{ id: 1 }, { id: 2 }], error: null, count: 2 }]);
    const rows = await fetchAllPages('bills', fetchPage);

    expect(rows).toEqual([{ id: 1 }, { id: 2 }]);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(fetchPage).toHaveBeenCalledWith(0, PAGE_SIZE - 1);
  });

  it('paginates until a short page is returned', async () => {
    const fullPage = Array.from({ length: PAGE_SIZE }, (_, i) => ({ id: i }));
    const remainder = [{ id: 'tail' }];
    const fetchPage = makeFetcher([
      { data: fullPage, error: null, count: PAGE_SIZE + 1 },
      { data: remainder, error: null, count: PAGE_SIZE + 1 },
    ]);

    const rows = await fetchAllPages<{ id: number | string }>('journal_lines', fetchPage);

    expect(rows).toHaveLength(PAGE_SIZE + 1);
    expect(rows[rows.length - 1]).toEqual({ id: 'tail' });
    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(fetchPage).toHaveBeenNthCalledWith(2, PAGE_SIZE, PAGE_SIZE * 2 - 1);
  });

  it('confirms an exact multiple of PAGE_SIZE with a final empty page', async () => {
    const fullPage = Array.from({ length: PAGE_SIZE }, (_, i) => ({ id: i }));
    const fetchPage = makeFetcher([
      { data: fullPage, error: null, count: PAGE_SIZE * 2 },
      { data: fullPage, error: null, count: PAGE_SIZE * 2 },
      { data: [], error: null, count: PAGE_SIZE * 2 },
    ]);

    const rows = await fetchAllPages('accounts', fetchPage);
    expect(rows).toHaveLength(PAGE_SIZE * 2);
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it('treats a null data page as zero rows', async () => {
    const fetchPage = makeFetcher([{ data: null, error: null, count: 0 }]);
    const rows = await fetchAllPages('accounts', fetchPage);
    expect(rows).toEqual([]);
  });

  it('throws when the row count cannot be verified', async () => {
    const fetchPage = makeFetcher([{ data: [{ id: 1 }], error: null, count: null }]);
    await expect(fetchAllPages('bills', fetchPage)).rejects.toThrow(
      'Could not verify the exact row count for bills.'
    );
  });

  it('throws when the row count changes between pages', async () => {
    const fullPage = Array.from({ length: PAGE_SIZE }, (_, i) => ({ id: i }));
    const fetchPage = makeFetcher(
      [
        { data: fullPage, error: null, count: null },
        { data: [{ id: 'tail' }], error: null, count: null },
      ],
      [PAGE_SIZE, PAGE_SIZE + 3]
    );

    await expect(fetchAllPages('bills', fetchPage)).rejects.toThrow(
      `The exact row count for bills changed while loading (${PAGE_SIZE} to ${PAGE_SIZE + 3}).`
    );
  });

  it('throws when fewer rows arrive than the promised count', async () => {
    const fetchPage = makeFetcher([{ data: [{ id: 1 }], error: null, count: 5 }]);
    await expect(fetchAllPages('bills', fetchPage)).rejects.toThrow(
      'Incomplete load for bills: received 1 of 5 rows.'
    );
  });

  it('propagates the page error', async () => {
    const fetchPage = makeFetcher([{ data: null, error: { message: 'RLS denied' }, count: null }]);
    await expect(fetchAllPages('bills', fetchPage)).rejects.toEqual({ message: 'RLS denied' });
  });
});
