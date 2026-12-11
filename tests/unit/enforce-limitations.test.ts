import { describe, expect, it } from "vitest";
import { mergeLimitations } from "@/lib/research/engine/enforce";

describe("report limitations say each thing once", () => {
  const code = [
    "18 promising posts could not be compared with their creators' usual results, so they are not counted as proven.",
    "Searches of X return samples of posts, not complete counts, so a post missing here may still exist.",
  ];

  it("drops a writer's line that only restates code's caveats in other words", () => {
    const written = [
      "18 promising posts could not be compared with their creators' usual results, so they are not counted as proven. Searches of X are samples, not a complete count, so a missing post may still exist.",
    ];
    expect(mergeLimitations(code, written)).toEqual(code);
  });

  it("keeps what is new in a writer's line", () => {
    const written = ["Searches of X are samples, not a complete count. Six breakouts came from four accounts, and two were the same creator."];
    expect(mergeLimitations(code, written)).toEqual([...code, "Six breakouts came from four accounts, and two were the same creator."]);
  });

  it("keeps distinct limitations that share a few words", () => {
    const written = ["3 relevant posts had no visible view counts, so they are used as context only.", "Parts of two posts are cut off in the evidence."];
    expect(mergeLimitations(code, written)).toEqual([...code, ...written]);
  });
});
