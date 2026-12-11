import { describe, expect, it } from "vitest";
import { readPages } from "@/lib/admin/costs";

/**
 * The database answers at most 1,000 rows per request and does not say when it cut a list short,
 * so the console reads long lists in pages. These tests drive the pager with a fake source.
 */

type Page = { data: { n: number }[] | null; error: { message: string } | null };

function source(total: number, pageLimit = 1000) {
  const asked: [number, number][] = [];
  const page = (from: number, to: number): Promise<Page> => {
    asked.push([from, to]);
    const end = Math.min(to + 1, total, from + pageLimit);
    return Promise.resolve({ data: Array.from({ length: Math.max(end - from, 0) }, (_, i) => ({ n: from + i })), error: null });
  };
  return { page, asked };
}

describe("reading long lists in pages", () => {
  it("reads past the 1,000-row cap of a single request", async () => {
    const s = source(2_345);
    const { rows, capped } = await readPages(s.page, 100_000, "test rows");
    expect(rows).toHaveLength(2_345);
    expect(rows[2_344]).toEqual({ n: 2_344 });
    expect(capped).toBe(false);
    expect(s.asked).toEqual([
      [0, 999],
      [1000, 1999],
      [2000, 2999],
    ]);
  });

  it("stops at the cap and says so", async () => {
    const s = source(5_000);
    const { rows, capped } = await readPages(s.page, 2_000, "test rows");
    expect(rows).toHaveLength(2_000);
    expect(capped).toBe(true);
  });

  it("asks once for a short list, and fails loudly when the database does", async () => {
    const s = source(3);
    expect((await readPages(s.page, 100_000, "test rows")).rows).toHaveLength(3);
    expect(s.asked).toHaveLength(1);
    await expect(readPages(() => Promise.resolve({ data: null, error: { message: "boom" } }), 10, "test rows")).rejects.toThrow();
  });
});
