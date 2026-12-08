// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PublishPlanForm } from "@/components/repairs/publish-plan-form";
import type { PublishPlanState } from "@/lib/repairs/plan-state";

const ID = "a".repeat(40);
const FINDINGS = "The screen connector is loose.";
const REPAIR = "Reseat the connector and test the display.";

afterEach(cleanup);

function findings() {
  return screen.getByRole("textbox", { name: /What we found/ }) as HTMLTextAreaElement;
}
function proposedRepair() {
  return screen.getByRole("textbox", { name: /Proposed repair/ }) as HTMLTextAreaElement;
}
function publishButton() {
  return screen.getByRole("button", { name: "Publish repair plan" });
}

describe("PublishPlanForm", () => {
  it("sends only the request ID and the two plan fields", async () => {
    const action = vi.fn(async (): Promise<PublishPlanState> => ({ status: "success" }));
    const user = userEvent.setup();
    render(<PublishPlanForm repairId={ID} action={action} />);

    await user.type(findings(), FINDINGS);
    await user.type(proposedRepair(), REPAIR);
    await user.click(publishButton());

    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    const [, formData] = action.mock.calls[0] as unknown as [PublishPlanState, FormData];
    expect([...formData.keys()].filter((k) => !k.startsWith("$ACTION")).sort()).toEqual([
      "findings",
      "proposedRepair",
      "repairId",
    ]);
    expect(formData.get("repairId")).toBe(ID);
    expect(formData.get("findings")).toBe(FINDINGS);
    expect(formData.get("proposedRepair")).toBe(REPAIR);
    await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
  });

  it("blocks blank or whitespace-only text with a validation message and does not send", async () => {
    const action = vi.fn(async (): Promise<PublishPlanState> => ({ status: "success" }));
    const user = userEvent.setup();
    render(<PublishPlanForm repairId={ID} action={action} />);

    await user.type(findings(), "   ");
    await user.click(publishButton());

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/What we found: Describe what you found\./);
    expect(alert.textContent).toMatch(/Proposed repair: Describe the repair you propose\./);
    expect(findings().getAttribute("aria-invalid")).toBe("true");
    expect(proposedRepair().getAttribute("aria-invalid")).toBe("true");
    expect(action).not.toHaveBeenCalled();
  });

  it("disables the button while publishing", async () => {
    let finish!: (state: PublishPlanState) => void;
    const action = vi.fn(
      () => new Promise<PublishPlanState>((resolve) => (finish = resolve)),
    );
    const user = userEvent.setup();
    render(<PublishPlanForm repairId={ID} action={action} />);

    await user.type(findings(), FINDINGS);
    await user.type(proposedRepair(), REPAIR);
    await user.click(publishButton());
    const pending = await screen.findByRole("button", { name: "Publishing…" });
    expect((pending as HTMLButtonElement).disabled).toBe(true);

    finish({ status: "success" });
    await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
  });

  it("keeps the typed text after a failed save so the technician can retry without retyping", async () => {
    const action = vi
      .fn<(previous: PublishPlanState, formData: FormData) => Promise<PublishPlanState>>()
      .mockImplementationOnce(async (_previous, formData) => ({
        status: "error",
        message: "We couldn’t publish the repair plan. Please try again.",
        errors: {},
        values: {
          findings: String(formData.get("findings")),
          proposedRepair: String(formData.get("proposedRepair")),
        },
      }))
      .mockResolvedValueOnce({ status: "success" });
    const user = userEvent.setup();
    render(<PublishPlanForm repairId={ID} action={action} />);

    await user.type(findings(), FINDINGS);
    await user.type(proposedRepair(), REPAIR);
    await user.click(publishButton());

    expect((await screen.findByRole("alert")).textContent).toMatch(/couldn’t publish the repair plan/);
    await waitFor(() => expect(findings().value).toBe(FINDINGS));
    expect(proposedRepair().value).toBe(REPAIR);
    expect((publishButton() as HTMLButtonElement).disabled).toBe(false);

    await user.click(publishButton());
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    const [, retried] = action.mock.calls[1];
    expect(retried.get("findings")).toBe(FINDINGS);
    expect(retried.get("proposedRepair")).toBe(REPAIR);
    await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
  });
});
