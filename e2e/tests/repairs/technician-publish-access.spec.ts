// story: FD-2 "Let technicians publish a diagnosis and proposed repair"
// plan: e2e/docs/plans/fd-2-publish-repair-plan.md (Spec C: P5, P6)
// covers: only technicians can publish (AC3) — a replayed publish action from a customer and
// from a signed-out visitor is rejected, with the technician's replay as the control; a
// customer cannot open the technician page and sees no plan there; a Submitted repair offers
// the technician no way to publish (AC2).
// Not covered here, by design: the Submitted-skip rejection and failed saves (integration
// tests plan-action.test.ts and store.test.ts).
//
// Every test seeds its own request(s) through the `seed` fixture.

import { test, expect } from "../../fixtures";
import {
  FINDINGS,
  PROPOSED,
  capture,
  fact,
  fillRepairPlan,
  findingsField,
  proposedField,
  publishButton,
  publishPlan,
  publishedPlan,
  replay,
  startReview,
  type CapturedAction,
} from "../../pages/repair-plan";
import { repairInput } from "../../support/data";

test.describe("Publishing a repair plan is for technicians only", { tag: "@repair" }, () => {
  test("A publish action replayed by a customer or a signed-out visitor is rejected; the technician's replay works", async ({
    page: signedOutPage,
    customerPage,
    technicianPage,
    customer,
    emulator,
    seed,
    marker,
  }) => {
    const tokenTarget = `${marker}-T`;
    const tokenOther = `${marker}-O`;
    let targetId = "";
    let otherId = "";
    let action: CapturedAction | null = null;

    const stored = async (id: string) =>
      (await emulator.repairsOwnedBy(customer.userId)).find((doc) => doc.id === id);

    await test.step("1. Seed two requests and move both to In Review", async () => {
      targetId = await seed({
        ownerId: customer.userId,
        overrides: repairInput(tokenTarget, { brand: "Plan Target" }),
      });
      otherId = await seed({
        ownerId: customer.userId,
        overrides: repairInput(tokenOther, { brand: "Plan Other" }),
      });
      await startReview(technicianPage, targetId);
      await startReview(technicianPage, otherId);
    });

    await test.step("2. The technician publishes the first request, which captures a real publish action", async () => {
      await technicianPage.goto(`/technician/repairs/${targetId}`);
      action = await capture(await publishPlan(technicianPage));
      await expect(fact(technicianPage, "Status")).toHaveText("Plan Ready");
    });

    await test.step("3. The server rejects the same action, aimed at the other request, from the customer and from a signed-out visitor", async () => {
      expect(action).not.toBeNull();
      // Load a page first so the browser-side session cookie is fresh.
      await customerPage.goto(`/customer/repairs/${otherId}`);
      await expect(fact(customerPage, "Status")).toHaveText("In Review");
      await replay(customerPage.request, action!, targetId, otherId);

      await signedOutPage.goto("/");
      await replay(signedOutPage.request, action!, targetId, otherId);

      const doc = await stored(otherId);
      expect(doc?.status).toBe("in_review");
      expect(doc?.plan).toBeUndefined();
      await customerPage.reload();
      await expect(fact(customerPage, "Status")).toHaveText("In Review");
      await expect(publishedPlan(customerPage)).toHaveCount(0);
    });

    await test.step("4. Control: the same replay from the technician does publish", async () => {
      // Proves the replay in step 3 was a real, well-formed action call.
      await technicianPage.goto(`/technician/repairs/${otherId}`);
      await expect(fact(technicianPage, "Status")).toHaveText("In Review");
      await replay(technicianPage.request, action!, targetId, otherId);
      await expect.poll(async () => (await stored(otherId))?.status).toBe("plan_ready");
    });
  });

  test("A customer opening the technician page of a Plan Ready repair is denied and sees no plan", async ({
    customerPage,
    technicianPage,
    customer,
    seed,
    marker,
  }) => {
    let id = "";

    await test.step("1. Seed a request, move it to In Review and publish a plan as the technician", async () => {
      id = await seed({
        ownerId: customer.userId,
        overrides: repairInput(marker, { brand: "Plan Denied" }),
      });
      await startReview(technicianPage, id);
      await fillRepairPlan(technicianPage);
      await publishButton(technicianPage).click();
      await expect(fact(technicianPage, "Status")).toHaveText("Plan Ready");
    });

    await test.step("2. The owner opens the technician URL and sees Access denied without the plan", async () => {
      await customerPage.goto(`/technician/repairs/${id}`);
      await expect(customerPage.getByRole("heading", { name: "Access denied" })).toBeVisible();
      await expect(publishButton(customerPage)).toHaveCount(0);
      const body = customerPage.locator("body");
      await expect(body).not.toContainText(FINDINGS);
      await expect(body).not.toContainText(PROPOSED);
    });
  });

  test("A Submitted repair offers the technician no plan form or publish button", async ({
    technicianPage,
    customer,
    seed,
    marker,
  }) => {
    let id = "";

    await test.step("1. Seed a Submitted request", async () => {
      id = await seed({
        ownerId: customer.userId,
        overrides: repairInput(marker, { brand: "Plan Submitted" }),
      });
    });

    await test.step("2. The technician's detail page shows Submitted and no way to publish", async () => {
      await technicianPage.goto(`/technician/repairs/${id}`);
      await expect(fact(technicianPage, "Status")).toHaveText("Submitted");
      await expect(
        technicianPage.getByRole("main").getByRole("button", { name: "Start review" }),
      ).toBeVisible();
      await expect(publishButton(technicianPage)).toHaveCount(0);
      await expect(findingsField(technicianPage)).toHaveCount(0);
      await expect(proposedField(technicianPage)).toHaveCount(0);
      await expect(publishedPlan(technicianPage)).toHaveCount(0);
    });
  });
});
