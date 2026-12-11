import { expect, it } from "vitest";
import { cn } from "@/lib/ui/cn";
it("keeps sizes and colours apart", () => {
  expect(cn("text-small text-muted")).toBe("text-small text-muted");
  expect(cn("text-small text-item")).toBe("text-item");
  expect(cn("text-muted text-fg")).toBe("text-fg");
});
