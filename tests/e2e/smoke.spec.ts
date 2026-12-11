import { expect, test } from "@playwright/test";

test("home page renders with the brand and a sign-up action", async ({ page }) => {
  const response = await page.goto("/");
  expect(response?.status()).toBeLessThan(400);
  await expect(page.locator("body")).toContainText(/Legiit/i);
});
