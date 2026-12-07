// story: FD-2 "Let technicians publish a diagnosis and proposed repair"
// covers: validation for missing text while In Review (AC1), publishing In Review → Plan Ready
// with persistence after refresh and no skipping from Submitted (AC2), visibility for the owner
// and not for other customers, and the server-side technician-only check (AC3).
// AC4 (a failed save keeps the repair In Review and the typed text) needs a database failure,
// which is covered by tests/integration/plan-action.test.ts and tests/unit/publish-plan-form.test.tsx.
//
// The test creates its own prerequisites: two Submitted requests for one disposable customer,
// written through the `seed` fixture, moved to In Review through the technician's UI. The
// technician queue is shared, so only this test's markers are asserted, never counts or order.

import type { APIRequestContext, Locator, Page, Request } from "@playwright/test";
import { test, expect } from "../../fixtures";
import { LIST_NAME, repairRow } from "../../pages/repair-list";
import { repairInput } from "../../support/data";

const FINDINGS = "The battery is swollen and pressing against the screen.";
const PROPOSED = "Replace the battery and check the screen for pressure damage.";

/** The <dd> of a labelled fact (<dt>label</dt><dd>value</dd>) on the request detail page. */
function fact(page: Page, label: string): Locator {
  return page
    .getByRole("main")
    .locator("dt", { hasText: new RegExp(`^${label}$`) })
    .locator("xpath=following-sibling::dd");
}

function publishButton(page: Page): Locator {
  return page.getByRole("main").getByRole("button", { name: "Publish repair plan" });
}

function findingsField(page: Page): Locator {
  return page.getByRole("main").getByRole("textbox", { name: /What we found/ });
}

function proposedField(page: Page): Locator {
  return page.getByRole("main").getByRole("textbox", { name: /Proposed repair/ });
}

/** The published plan: a region headed "Repair plan" with one sub-heading per field. */
function publishedPlan(page: Page): Locator {
  return page.getByRole("main").getByRole("region", { name: "Repair plan" });
}

function planPart(page: Page, label: string): Locator {
  return publishedPlan(page).getByRole("region", { name: label });
}

/** The parts of a captured Server Action request needed to send it again. */
type CapturedAction = { url: string; headers: Record<string, string>; body: string };

async function capture(request: Request): Promise<CapturedAction> {
  const all = await request.allHeaders();
  const headers: Record<string, string> = {};
  for (const name of ["next-action", "content-type", "accept", "origin"]) {
    if (all[name]) headers[name] = all[name];
  }
  return { url: request.url(), headers, body: request.postData() ?? "" };
}

/** Sends the captured action again, aimed at another request ID, with the caller's own session. */
async function replay(
  api: APIRequestContext,
  action: CapturedAction,
  fromId: string,
  toId: string,
): Promise<void> {
  expect(action.body, "the captured action carries the request ID").toContain(fromId);
  await api.post(action.url, {
    headers: action.headers,
    data: action.body.split(fromId).join(toId),
    maxRedirects: 0,
    failOnStatusCode: false,
  });
}

async function startReview(page: Page, id: string): Promise<void> {
  await page.goto(`/technician/repairs/${id}`);
  await expect(fact(page, "Status")).toHaveText("Submitted");
  await page.getByRole("main").getByRole("button", { name: "Start review" }).click();
  await expect(fact(page, "Status")).toHaveText("In Review");
}

test.describe("Technician publishes a repair plan", { tag: "@repair" }, () => {
  test("A technician publishes a plan on an In Review repair; only the owner can read it and only technicians can publish", async ({
    page: signedOutPage,
    customerPage,
    otherCustomerPage,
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

    await test.step("1. Seed two Submitted requests; a Submitted repair offers no way to publish a plan", async () => {
      targetId = await seed({
        ownerId: customer.userId,
        overrides: repairInput(tokenTarget, { brand: "Plan Target" }),
      });
      otherId = await seed({
        ownerId: customer.userId,
        overrides: repairInput(tokenOther, { brand: "Plan Other" }),
      });

      await technicianPage.goto(`/technician/repairs/${targetId}`);
      await expect(fact(technicianPage, "Status")).toHaveText("Submitted");
      await expect(publishButton(technicianPage)).toHaveCount(0);
      await expect(findingsField(technicianPage)).toHaveCount(0);
    });

    await test.step("2. Move both requests to In Review through the technician's UI", async () => {
      await startReview(technicianPage, targetId);
      await startReview(technicianPage, otherId);
      await expect.poll(async () => (await stored(targetId))?.status).toBe("in_review");
      await expect.poll(async () => (await stored(otherId))?.status).toBe("in_review");
    });

    await test.step("3. Blank and whitespace-only text shows validation messages and leaves the repair In Review", async () => {
      await technicianPage.goto(`/technician/repairs/${targetId}`);
      await expect(fact(technicianPage, "Status")).toHaveText("In Review");

      await publishButton(technicianPage).click();
      const alert = technicianPage.getByRole("main").getByRole("alert");
      await expect(alert).toContainText("Describe what you found.");
      await expect(alert).toContainText("Describe the repair you propose.");

      await findingsField(technicianPage).fill(FINDINGS);
      await proposedField(technicianPage).fill("   \n  ");
      await publishButton(technicianPage).click();
      await expect(alert).toContainText("Describe the repair you propose.");
      await expect(alert).not.toContainText("Describe what you found.");
      // What was typed stays.
      await expect(findingsField(technicianPage)).toHaveValue(FINDINGS);

      await technicianPage.reload();
      await expect(fact(technicianPage, "Status")).toHaveText("In Review");
      const doc = await stored(targetId);
      expect(doc?.status).toBe("in_review");
      expect(doc?.plan).toBeUndefined();
    });

    await test.step("4. While In Review, the customer sees no plan", async () => {
      await customerPage.goto(`/customer/repairs/${targetId}`);
      await expect(fact(customerPage, "Status")).toHaveText("In Review");
      await expect(publishedPlan(customerPage)).toHaveCount(0);
      await expect(publishButton(customerPage)).toHaveCount(0);
    });

    await test.step("5. The technician publishes the plan; the page shows Plan Ready and the plan", async () => {
      await findingsField(technicianPage).fill(FINDINGS);
      await proposedField(technicianPage).fill(PROPOSED);

      const sent = technicianPage.waitForRequest(
        (request) => request.method() === "POST" && "next-action" in request.headers(),
      );
      await publishButton(technicianPage).click();
      action = await capture(await sent);

      await expect(fact(technicianPage, "Status")).toHaveText("Plan Ready");
      await expect(planPart(technicianPage, "What we found")).toContainText(FINDINGS);
      await expect(planPart(technicianPage, "Proposed repair")).toContainText(PROPOSED);
      await expect(publishButton(technicianPage)).toHaveCount(0);
      await expect
        .poll(async () => stored(targetId))
        .toMatchObject({
          status: "plan_ready",
          plan: { findings: FINDINGS, proposedRepair: PROPOSED },
        });
    });

    await test.step("6. After a refresh, the technician still sees the saved plan and Plan Ready", async () => {
      await technicianPage.reload();
      await expect(fact(technicianPage, "Status")).toHaveText("Plan Ready");
      await expect(planPart(technicianPage, "What we found")).toContainText(FINDINGS);
      await expect(planPart(technicianPage, "Proposed repair")).toContainText(PROPOSED);
      await expect(publishButton(technicianPage)).toHaveCount(0);

      await technicianPage.goto("/technician");
      const row = repairRow(technicianPage, LIST_NAME.technician, tokenTarget);
      await expect(row.getByText("Plan Ready", { exact: true })).toBeVisible();
    });

    await test.step("7. After a refresh, the owner sees Plan Ready and both fields", async () => {
      await customerPage.reload();
      await expect(fact(customerPage, "Status")).toHaveText("Plan Ready");
      await expect(planPart(customerPage, "What we found")).toContainText(FINDINGS);
      await expect(planPart(customerPage, "Proposed repair")).toContainText(PROPOSED);
      await expect(publishButton(customerPage)).toHaveCount(0);

      await customerPage.goto("/customer");
      const row = repairRow(customerPage, LIST_NAME.customer, tokenTarget);
      await expect(row.getByText("Plan Ready", { exact: true })).toBeVisible();
      const otherRow = repairRow(customerPage, LIST_NAME.customer, tokenOther);
      await expect(otherRow.getByText("In Review", { exact: true })).toBeVisible();
    });

    await test.step("8. Another customer cannot read the plan", async () => {
      await otherCustomerPage.goto(`/customer/repairs/${targetId}`);
      await expect(otherCustomerPage.getByRole("heading", { name: "Page not found" })).toBeVisible();
      const body = otherCustomerPage.locator("body");
      await expect(body).not.toContainText(FINDINGS);
      await expect(body).not.toContainText(PROPOSED);
    });

    await test.step("9. The server rejects the same publish action from the customer and from a signed-out visitor", async () => {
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

    await test.step("10. Control: the same replay from the technician does publish", async () => {
      // Proves the replay in step 9 was a real, well-formed action call.
      await technicianPage.goto(`/technician/repairs/${otherId}`);
      await expect(fact(technicianPage, "Status")).toHaveText("In Review");
      await replay(technicianPage.request, action!, targetId, otherId);
      await expect.poll(async () => (await stored(otherId))?.status).toBe("plan_ready");
    });
  });
});
