# FD-1: Technician "Start review" (Submitted -> In Review): Test Plan

Status: **Historical planning draft.** This records the proposed scenarios before
browser verification. See the [technician review spec](../../tests/repairs/technician-start-review.spec.ts),
[customer access spec](../../tests/repairs/customer-no-technician-access.spec.ts),
and [review action integration tests](../../../tests/integration/review-action.test.ts)
for the automated coverage that shipped.
Source of truth: Jira FD-1 acceptance criteria (AC1-AC6). Scope: only Submitted -> In Review.
QA handoff: two separate test accounts in a test environment; automated coverage required for the successful
transition (S1) and the customer permission check (S5). The remaining scenarios are recommended coverage.

## Planning limitations

- The `playwright-test` MCP tools (`planner_setup_page`, `planner_save_plan`, `browser_*`) were **not available** in
  this session, so no seed was run and the UI was not driven. Selectors/labels below come from the AC wording and
  the app's visible strings found by searching application code (button "Start review", status label "In Review",
  failure copy, `role="alert"`). Existing specs were deliberately not read.
- Every scenario must be confirmed against the running app (port 3100 test server, Firestore emulator) before
  tests are generated.

## Conventions and seeds

- Seeds: `e2e/planner/seeds/seed.spec.ts` (signed out), `seed.customer.spec.ts` (disposable customer + 1 request),
  `seed.technician.spec.ts` (disposable technician + 1 queued request, owned by another synthetic owner).
- Accounts are disposable and created per test; records are found by unique `marker`, never by position/count/ID.
  Preconditions are written with the `seed` fixture, not through the UI. Synthetic data only.
- Seeded status: all scenarios need a request in status **Submitted** unless stated. Scenarios that need a
  customer plus technician use the `customerPage` / `technicianPage` fixtures in one test (separate contexts).
- Each scenario assumes a blank state and is independent. Tests import `test`/`expect` from `e2e/fixtures`.

---

## S1. Technician starts review on a Submitted repair (AC1)  [AUTOMATE]
Seed: `seed.technician.spec.ts`

1. Seed a Submitted request (marker M) owned by another user.
2. As technician, open `/technician`, find the row for M, open its detail page.
3. Verify status shows "Submitted" and a "Start review" button is visible.
4. Click "Start review".
5. Expected: while saving the button shows "Saving…" and is disabled; afterwards the detail page shows "In Review"
   and no longer shows "Submitted" as the status. No error alert.
Failure: status unchanged, error shown, or button still present after success.

## S2. Status persists for the technician after refresh and in the queue (AC2)
Seed: `seed.technician.spec.ts`

1. Complete S1 steps 1-5.
2. Reload the detail page. Expected: still "In Review", no "Start review" button.
3. Navigate back to `/technician`. Expected: the row for M shows "In Review".
Failure: reverts to Submitted after reload or in the queue.

## S3. Customer sees In Review after reload; other requests unchanged (AC3)
Seed: `seed.customer.spec.ts` + technician fixture in the same test (two accounts)

1. As the customer, seed two requests: A (marker MA) and B (marker MB), both Submitted, owned by the customer.
   (Optionally a third request C owned by another user.)
2. As the customer, open A's detail page and the "My repairs" list; both show "Submitted".
3. As the technician (separate context), open A's detail page and click "Start review"; confirm "In Review".
4. As the customer, reload A's detail page. Expected: "In Review".
5. As the customer, open "My repairs": A shows "In Review"; B still "Submitted" (and C unchanged for its owner/queue).
Failure: customer page stale after reload, or B's status changed.

## S4. Customer UI offers no way to start review (AC4, UI)
Seed: `seed.customer.spec.ts`

1. As customer, seed a Submitted request and open `/customer/repairs/<id>` (own request).
2. Expected: status "Submitted" visible; no "Start review" button anywhere on the page.
3. As the customer, navigate directly to `/technician` and `/technician/repairs/<id>`.
   Expected: access denied / redirect / not-found (record exact behavior); the request's status stays Submitted
   (verify afterwards through the owner's own detail page).

## S5. Server rejects status change from a customer account (AC4, server)  [AUTOMATE]
Seed: `seed.customer.spec.ts` (+ technician fixture for the after-check)

1. Seed a Submitted request owned by the customer.
2. As the signed-in customer, attempt the Start-review server action / endpoint directly (HTTP POST with the
   customer's session, form field `repairId` = request ID; capture the real action request shape from a technician
   submission or use the API route if the implementation exposes one).
3. Expected: the server rejects the request (4xx / redirect to forbidden, not a 2xx success state); nothing is saved.
4. Reload the customer's detail page: still "Submitted". Technician's queue row also still "Submitted".
5. Also try with a posted `status=in_review` / extra fields: still no change.
Failure: any 2xx success result or status change.

## S6. Server rejects status change from a signed-out visitor (AC4, server)
Seed: `seed.spec.ts` (signed out) + `emulator`/`seed` fixture for data

1. Seed a Submitted request.
2. Without a session (fresh context), POST the same action/request as in S5.
   Also visit `/technician/repairs/<id>` unauthenticated.
3. Expected: rejected / redirected to sign-in; no status change; verify afterwards through the technician view
   that status is still "Submitted".

## S7. Button removed once In Review; repeat submission is idempotent (AC5)
Seed: `seed.technician.spec.ts`

1. Seed a Submitted request, open it as technician, click "Start review". Expect "In Review" and no button.
2. Reload: still no "Start review" button.
3. Repeat submission, two ways:
   a. Open the same detail page in two technician tabs while Submitted; start review in tab 1; then click
      "Start review" in tab 2 (stale page).
   b. Double-click / submit twice quickly in one tab.
4. Expected: status remains "In Review" (never reverts or errors into an inconsistent state); after reload both
   tabs show "In Review" and no button. Record whether tab 2 shows a message (success vs error); either is acceptable
   only if the final status is "In Review".
5. Verify the queue and customer view still show "In Review".

## S8. Failed update keeps last confirmed status and allows retry (AC6)
Seed: `seed.technician.spec.ts`

1. Seed a Submitted request, open its detail page as technician.
2. Make the save fail on the first attempt (browser-level: intercept the Start-review POST with `page.route` and
   abort / return 500; do not alter app code or point at live services).
3. Click "Start review".
4. Expected: an alert explains it couldn't save the change (copy found in code: "We couldn't save the change. The
   status shown is the last saved one. Please try again."); status still "Submitted"; "Start review" button still
   visible and enabled.
5. Remove the interception and click "Start review" again. Expected: success, status "In Review", button removed,
   alert gone.
6. Reload to confirm persisted "In Review".
Failure: status displayed as In Review after a failed save, no error message, or button missing/disabled after failure.

## S9. Negative/edge checks (recommended, lower priority)
Seed: `seed.technician.spec.ts`

1. Technician opens `/technician/repairs/<nonexistent-valid-format-id>`: expect a not-found page, no button.
2. Technician opens a request already In Review (seeded directly with that status if the seed helper allows):
   no "Start review" button; status "In Review".
3. Queue shows the status for each seeded request without changing other rows (find rows by marker only).

---

## Observed behavior vs acceptance criteria

Live observation was not possible (no planner tools). Findings from non-test code search only:

| AC | Finding |
| --- | --- |
| AC1, AC2 | Implementation appears present: `StartReviewForm` ("Start review"), server action `startReview`, store transition to `in_review`, `revalidatePath` for technician detail, queue, customer detail and list. Not verified in browser. |
| AC3 | Action revalidates customer detail/list paths; "their other requests unchanged" relies on a per-request write ("only the status field is written"). Unverified. |
| AC4 | Action calls `requireRole("technician")` first; UI form is only rendered for technicians. Server rejection shape (status code/redirect) is unknown, so S5/S6 assertions must be finalized after observation. |
| AC5 | Store comment says a request already In Review stays In Review; form is hidden when status is not Submitted. Behavior of a stale second tab's message is unspecified in the AC. |
| AC6 | Error copy and `role="alert"` exist; AC says "explains it couldn't save", the copy matches in intent. Also a different message "This repair request no longer exists." exists for not-found (outside the AC). |
| Docs | `README.md` already describes the feature; AC states "Current behavior: read-only", which is outdated on this branch, i.e. **the feature appears already implemented**. |
| Test env | Both AC4 server rejection tests need a way to call the action outside the UI; Next server actions use an opaque action ID, so the practical approach is to capture the POST from a technician flow or assert via UI/route access denial. Needs a decision. |
