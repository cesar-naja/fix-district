// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovePlanForm } from "@/components/repairs/approve-plan-form";
import type { ApprovePlanState } from "@/lib/repairs/approval-state";

const ID = "a".repeat(40);

afterEach(cleanup);

describe("ApprovePlanForm", () => {
  it("sends only the request ID", async () => {
    const action = vi.fn(async (): Promise<ApprovePlanState> => ({ status: "success" }));
    const user = userEvent.setup();
    render(<ApprovePlanForm repairId={ID} action={action} />);

    await user.click(screen.getByRole("button", { name: "Approve repair plan" }));

    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    const [, formData] = action.mock.calls[0] as unknown as [ApprovePlanState, FormData];
    expect([...formData.keys()].filter((k) => !k.startsWith("$ACTION"))).toEqual(["repairId"]);
    expect(formData.get("repairId")).toBe(ID);
  });

  it("disables the button while saving, then disappears only once the approval is saved", async () => {
    let finish!: (state: ApprovePlanState) => void;
    const action = vi.fn(
      () => new Promise<ApprovePlanState>((resolve) => (finish = resolve)),
    );
    const user = userEvent.setup();
    render(<ApprovePlanForm repairId={ID} action={action} />);

    await user.click(screen.getByRole("button", { name: "Approve repair plan" }));
    const pending = await screen.findByRole("button", { name: "Approving…" });
    expect((pending as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toBe("Saving your approval…");

    finish({ status: "success" });
    await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
  });

  it("explains a failed save and lets the customer try again", async () => {
    const action = vi
      .fn<() => Promise<ApprovePlanState>>()
      .mockResolvedValueOnce({
        status: "error",
        message: "We couldn’t save your approval. The repair is still Plan Ready. Please try again.",
      })
      .mockResolvedValueOnce({ status: "success" });
    const user = userEvent.setup();
    render(<ApprovePlanForm repairId={ID} action={action} />);

    await user.click(screen.getByRole("button", { name: "Approve repair plan" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/couldn’t save your approval/);
    const retry = screen.getByRole("button", { name: "Approve repair plan" });
    expect((retry as HTMLButtonElement).disabled).toBe(false);

    await user.click(retry);
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
  });
});
