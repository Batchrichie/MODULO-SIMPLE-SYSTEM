import { describe, expect, it, vi } from 'vitest';

// data.ts transitively loads supabaseClient.ts, which fail-fasts on missing
// environment variables at import time. mergePendingRows itself is pure, so a
// stub keeps this test focused on the merge logic.
vi.mock('../supabaseClient', () => ({ supabase: {} }));

import { mergePendingRows } from './data';

type Row = { id: string; label?: string };

const row = (id: string, label = id): Row => ({ id, label });

describe('mergePendingRows', () => {
  it('returns authoritative rows untouched when there are no pending rows', () => {
    const authoritative = [row('a'), row('b')];
    expect(mergePendingRows(authoritative, [])).toEqual(authoritative);
  });

  it('lets a pending refresh row override the authoritative row with the same id', () => {
    const authoritative = [row('a', 'stale'), row('b')];
    const local = [{ id: 'a', label: 'fresh', __pendingRefresh: true } as Row & { __pendingRefresh?: boolean }];
    const merged = mergePendingRows(authoritative, local);

    expect(merged).toHaveLength(2);
    expect(merged.find((r) => r.id === 'a')?.label).toBe('fresh');
    expect(merged.find((r) => r.id === 'b')?.label).toBe('b');
  });

  it('treats TEMP- and PENDING- prefixed rows as pending even without the marker flag', () => {
    const authoritative = [row('a')];
    const local = [row('TEMP-x'), row('PENDING-y'), row('z')];
    const merged = mergePendingRows(authoritative, local);

    // Only the TEMP-/PENDING- rows survive; the plain local row is ignored.
    expect(merged.map((r) => r.id).sort()).toEqual(['PENDING-y', 'TEMP-x', 'a']);
    expect(merged.some((r) => r.id === 'z')).toBe(false);
  });

  it('ignores rows that are neither marked pending nor prefixed', () => {
    const authoritative = [row('a')];
    const local = [row('plain-local')];
    expect(mergePendingRows(authoritative, local)).toEqual([row('a')]);
  });

  it('prepends pending rows that the backend has not returned yet', () => {
    const authoritative = [row('a')];
    const local = [row('TEMP-new'), row('unrelated')];
    const merged = mergePendingRows(authoritative, local);

    expect(merged[0]).toEqual(row('TEMP-new'));
    expect(merged).toHaveLength(2);
  });

  it('keeps a pending row even after its id reaches the authoritative set, overriding it', () => {
    const authoritative = [row('a'), row('TEMP-1', 'backend copy')];
    const local = [row('TEMP-1', 'optimistic copy')];
    const merged = mergePendingRows(authoritative, local);

    expect(merged).toHaveLength(2);
    expect(merged.find((r) => r.id === 'TEMP-1')?.label).toBe('optimistic copy');
  });
});
