// story: FD-2 "Let technicians publish a diagnosis and proposed repair"
// plan: e2e/docs/plans/fd-2-publish-repair-plan.md (Spec A: P1-P4)
// covers: publishing In Review → Plan Ready (AC2), persistence after refresh for the
// technician (detail page and queue row), the owner's view before and after publication
// with both saved fields (AC3), and that another customer never sees the request or plan.
//
// The test seeds its own Submitted request for one disposable customer through the `seed`
// fixture and moves it to In Review through the technician's UI. The technician queue is
// shared, so only this test's marker is asserted, never counts or order.

import { test, expect } from "../../fixtures";
import { LIST_NAME, repairRow } from "../../pages/repair-list";
import {
  FINDINGS,
  PROPOSED,
  fact,
  fillRepairPlan,
  planPart,
  publishButton,
  publishedPlan,
  startReview,
} from "../../pages/repair-plan";
import { repairInput } from "../../support/data";

test.describe("Technician publishes a repair plan", { tag: "@repair" }, () => {
  test("A technician publishes a plan on an In Review repair and the owner sees it after a refresh", async ({
    customerPage,
    otherCustomerPage,
    technicianPage,
    customer,
    seed,
    marker,
  }) => {
    let id = "";

    await test.step("1. Seed a Submitted request and move it to In Review as the technician", async () => {
      id = await seed({
        ownerId: customer.userId,
        overrides: repairInput(marker, { brand: "Plan Journey" }),
      });
      await startReview(technicianPage, id);
    });

    await test.step("2. While In Review, the owner sees no plan and no publish control", async () => {
      await customerPage.goto(`/customer/repairs/${id}`);
      await expect(fact(customerPage, "Status")).toHaveText("In Review");
      await expect(publishedPlan(customerPage)).toHaveCount(0);
      await expect(publishButton(customerPage)).toHaveCount(0);
    });

    await test.step("3. Before publication, another customer gets the Not Found view and no list entry", async () => {
      await otherCustomerPage.goto(`/customer/repairs/${id}`);
      await expect(otherCustomerPage.getByRole("heading", { name: "Page not found" })).toBeVisible();
      await otherCustomerPage.goto("/customer");
      await expect(repairRow(otherCustomerPage, LIST_NAME.customer, marker)).toHaveCount(0);
    });

    await test.step("4. The technician publishes the plan; the page shows Plan Ready and the plan", async () => {
      await technicianPage.goto(`/technician/repairs/${id}`);
      await expect(fact(technicianPage, "Status")).toHaveText("In Review");
      await fillRepairPlan(technicianPage);
      await publishButton(technicianPage).click();

      await expect(fact(technicianPage, "Status")).toHaveText("Plan Ready");
      await expect(planPart(technicianPage, "What we found")).toContainText(FINDINGS);
      await expect(planPart(technicianPage, "Proposed repair")).toContainText(PROPOSED);
      await expect(publishButton(technicianPage)).toHaveCount(0);
    });

    await test.step("5. After a refresh, the technician still sees the saved plan, and the queue row says Plan Ready", async () => {
      await technicianPage.reload();
      await expect(fact(technicianPage, "Status")).toHaveText("Plan Ready");
      await expect(planPart(technicianPage, "What we found")).toContainText(FINDINGS);
      await expect(planPart(technicianPage, "Proposed repair")).toContainText(PROPOSED);
      await expect(publishButton(technicianPage)).toHaveCount(0);

      await technicianPage.goto("/technician");
      const row = repairRow(technicianPage, LIST_NAME.technician, marker);
      await expect(row.getByText("Plan Ready", { exact: true })).toBeVisible();
    });

    await test.step("6. After a refresh, the owner sees Plan Ready and both fields", async () => {
      await customerPage.reload();
      await expect(fact(customerPage, "Status")).toHaveText("Plan Ready");
      await expect(planPart(customerPage, "What we found")).toContainText(FINDINGS);
      await expect(planPart(customerPage, "Proposed repair")).toContainText(PROPOSED);
      await expect(publishButton(customerPage)).toHaveCount(0);

      await customerPage.goto("/customer");
      const row = repairRow(customerPage, LIST_NAME.customer, marker);
      await expect(row.getByText("Plan Ready", { exact: true })).toBeVisible();
    });

    await test.step("7. After publication, another customer still gets Not Found and cannot read the plan", async () => {
      await otherCustomerPage.goto(`/customer/repairs/${id}`);
      await expect(otherCustomerPage.getByRole("heading", { name: "Page not found" })).toBeVisible();
      const body = otherCustomerPage.locator("body");
      await expect(body).not.toContainText(FINDINGS);
      await expect(body).not.toContainText(PROPOSED);

      await otherCustomerPage.goto("/customer");
      await expect(repairRow(otherCustomerPage, LIST_NAME.customer, marker)).toHaveCount(0);
      await expect(otherCustomerPage.locator("body")).not.toContainText(FINDINGS);
      await expect(otherCustomerPage.locator("body")).not.toContainText(PROPOSED);
    });
  });
});
