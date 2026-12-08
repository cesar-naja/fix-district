// story: FD-2 "Let technicians publish a diagnosis and proposed repair"
// plan: e2e/docs/plans/fd-2-publish-repair-plan.md (Spec B: P7)
// covers: AC1 — publishing needs both "What we found" and "Proposed repair". Empty and
// whitespace-only text is rejected with a message naming each missing field, the repair
// stays In Review, and nothing is saved. The 2,000-character limit is covered by unit tests.
//
// The test seeds its own Submitted request and moves it to In Review through the UI.

import { test, expect } from "../../fixtures";
import {
  FINDINGS,
  PROPOSED,
  fact,
  findingsField,
  proposedField,
  publishButton,
  publishedPlan,
  startReview,
} from "../../pages/repair-plan";
import { repairInput } from "../../support/data";

const FOUND_ERROR = "What we found: Describe what you found.";
const PROPOSED_ERROR = "Proposed repair: Describe the repair you propose.";

test.describe("Technician publishes a repair plan: validation", { tag: "@repair" }, () => {
  test("Empty or whitespace-only plan text is rejected and the repair stays In Review", async ({
    technicianPage,
    customer,
    emulator,
    seed,
    marker,
  }) => {
    let id = "";
    const alert = technicianPage.getByRole("main").getByRole("alert");

    await test.step("1. Seed a request and move it to In Review", async () => {
      id = await seed({
        ownerId: customer.userId,
        overrides: repairInput(marker, { brand: "Plan Validation" }),
      });
      await startReview(technicianPage, id);
    });

    await test.step("2. Both fields empty: both messages, both fields marked invalid", async () => {
      await publishButton(technicianPage).click();
      await expect(alert).toContainText(FOUND_ERROR);
      await expect(alert).toContainText(PROPOSED_ERROR);
      await expect(findingsField(technicianPage)).toHaveAttribute("aria-invalid", "true");
      await expect(proposedField(technicianPage)).toHaveAttribute("aria-invalid", "true");
      await expect(fact(technicianPage, "Status")).toHaveText("In Review");
    });

    await test.step("3. Only \"What we found\" filled: only the proposed-repair message; typed text stays", async () => {
      await findingsField(technicianPage).fill(FINDINGS);
      await proposedField(technicianPage).fill("   \n\t ");
      await publishButton(technicianPage).click();
      await expect(alert).toContainText(PROPOSED_ERROR);
      await expect(alert).not.toContainText(FOUND_ERROR);
      await expect(findingsField(technicianPage)).toHaveValue(FINDINGS);
      await expect(fact(technicianPage, "Status")).toHaveText("In Review");
    });

    await test.step("4. Only \"Proposed repair\" filled: only the found message; typed text stays", async () => {
      await findingsField(technicianPage).fill("   \n\t ");
      await proposedField(technicianPage).fill(PROPOSED);
      await publishButton(technicianPage).click();
      await expect(alert).toContainText(FOUND_ERROR);
      await expect(alert).not.toContainText(PROPOSED_ERROR);
      await expect(proposedField(technicianPage)).toHaveValue(PROPOSED);
      await expect(fact(technicianPage, "Status")).toHaveText("In Review");
    });

    await test.step("5. Both whitespace-only: both messages", async () => {
      await findingsField(technicianPage).fill("   ");
      await proposedField(technicianPage).fill("\n  \t");
      await publishButton(technicianPage).click();
      await expect(alert).toContainText(FOUND_ERROR);
      await expect(alert).toContainText(PROPOSED_ERROR);
      await expect(fact(technicianPage, "Status")).toHaveText("In Review");
    });

    await test.step("6. After a reload the repair is still In Review with no plan", async () => {
      await technicianPage.reload();
      await expect(fact(technicianPage, "Status")).toHaveText("In Review");
      await expect(publishedPlan(technicianPage)).toHaveCount(0);
      await expect(publishButton(technicianPage)).toBeVisible();
      const doc = (await emulator.repairsOwnedBy(customer.userId)).find((d) => d.id === id);
      expect(doc?.status).toBe("in_review");
      expect(doc?.plan).toBeUndefined();
    });
  });
});
