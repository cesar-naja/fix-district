import type { APIRequestContext, Locator, Page, Request } from "@playwright/test";
import { expect } from "../fixtures";

/** Shared by the FD-2 "publish a repair plan" specs. */

export const FINDINGS = "The battery is swollen and pressing against the screen.";
export const PROPOSED = "Replace the battery and check the screen for pressure damage.";

/** The <dd> of a labelled fact (<dt>label</dt><dd>value</dd>) on the request detail page. */
export function fact(page: Page, label: string): Locator {
  return page
    .getByRole("main")
    .locator("dt", { hasText: new RegExp(`^${label}$`) })
    .locator("xpath=following-sibling::dd");
}

export function publishButton(page: Page): Locator {
  return page.getByRole("main").getByRole("button", { name: "Publish repair plan" });
}

// getByLabel("What we found") would also match the published sub-region, so the form
// fields are located by the textbox role.
export function findingsField(page: Page): Locator {
  return page.getByRole("main").getByRole("textbox", { name: /What we found/ });
}

export function proposedField(page: Page): Locator {
  return page.getByRole("main").getByRole("textbox", { name: /Proposed repair/ });
}

/** The published plan: a region headed "Repair plan" with one sub-heading per field. */
export function publishedPlan(page: Page): Locator {
  return page.getByRole("main").getByRole("region", { name: "Repair plan" });
}

export function planPart(page: Page, label: string): Locator {
  return publishedPlan(page).getByRole("region", { name: label });
}

/** Moves a Submitted request to In Review through the technician's UI. */
export async function startReview(page: Page, id: string): Promise<void> {
  await page.goto(`/technician/repairs/${id}`);
  await expect(fact(page, "Status")).toHaveText("Submitted");
  await page.getByRole("main").getByRole("button", { name: "Start review" }).click();
  await expect(fact(page, "Status")).toHaveText("In Review");
}

export async function fillRepairPlan(page: Page): Promise<void> {
  await findingsField(page).fill(FINDINGS);
  await proposedField(page).fill(PROPOSED);
}

/** Publishes the plan and returns the request for the access test. */
export async function publishPlan(page: Page): Promise<Request> {
  await fillRepairPlan(page);
  const sent = page.waitForRequest(
    (request) => request.method() === "POST" && "next-action" in request.headers(),
  );
  await publishButton(page).click();
  return sent;
}

/** The parts of a captured Server Action request needed to send it again. */
export type CapturedAction = { url: string; headers: Record<string, string>; body: string };

export async function capture(request: Request): Promise<CapturedAction> {
  const all = await request.allHeaders();
  const headers: Record<string, string> = {};
  for (const name of ["next-action", "content-type", "accept", "origin"]) {
    if (all[name]) headers[name] = all[name];
  }
  return { url: request.url(), headers, body: request.postData() ?? "" };
}

/** Sends the captured action again, aimed at another request ID, with the caller's own session. */
export async function replay(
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
