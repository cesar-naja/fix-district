// story: FD-1 "Let technicians mark a repair as In Review"
// covers: S4 — a customer account cannot open the technician detail page for a
// Submitted request (no Start review control), and the request stays Submitted.

import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../../fixtures";
import { repairInput } from "../../support/data";

/** The <dd> of a labelled fact (<dt>label</dt><dd>value</dd>) on the request detail page. */
function fact(page: Page, label: string): Locator {
  return page
    .getByRole("main")
    .locator("dt", { hasText: new RegExp(`^${label}$`) })
    .locator("xpath=following-sibling::dd");
}

test.describe("Customer cannot use technician pages", { tag: "@repair" }, () => {
  test("A customer opening a technician request URL is denied and the request stays Submitted", async ({
    customerPage,
    customer,
    seed,
    marker,
  }) => {
    let id = "";

    await test.step("1. Seed a Submitted request owned by the customer", async () => {
      id = await seed({
        ownerId: customer.userId,
        overrides: repairInput(marker, { brand: "No Tech Access" }),
      });
    });

    await test.step("2. The customer opens the technician detail URL and sees Access denied", async () => {
      await customerPage.goto(`/technician/repairs/${id}`);
      await expect(customerPage.getByRole("heading", { name: "Access denied" })).toBeVisible();
      await expect(
        customerPage.getByRole("main").getByRole("button", { name: "Start review" }),
      ).toHaveCount(0);
    });

    await test.step("3. The customer's own detail page still shows Submitted", async () => {
      await customerPage.goto(`/customer/repairs/${id}`);
      await expect(fact(customerPage, "Status")).toHaveText("Submitted");
    });
  });
});
