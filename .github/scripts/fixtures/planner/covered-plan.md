# FD-1 coverage plan (fixture: every criterion covered)

## Planner handoff

- Jira issue: FD-1
- Tested commit: `0123456789abcdef0123456789abcdef01234567`
- Browser verification: Complete
- Coverage result: No test changes needed
- Blocker: None

## Acceptance criteria coverage

| Criterion | Outcome | Evidence (spec, assertion, layer) | Rationale |
| --- | --- | --- | --- |
| AC1: A technician moves a Submitted request to In Review | Keep | `e2e/tests/repairs/technician-start-review.spec.ts` asserts `toHaveText("In Review")` on the technician page (browser); `tests/integration/review-action.test.ts` asserts `expect(data.status).toBe("in_review")` (integration) | Either test fails if the transition breaks. |
| AC2: Customers cannot start a review | Keep | `e2e/tests/repairs/customer-no-technician-access.spec.ts` asserts the "Access denied" heading (browser); `tests/integration/review-action.test.ts` asserts `rejects.toThrow("403")` (integration) | Covered at UI and server layers. |
| AC3: A failed save is explained and can be retried | Keep | `tests/unit/start-review-form.test.tsx` asserts the `findByRole("alert")` message and re-enabled retry button (unit); `tests/integration/review-action.test.ts` asserts the retry succeeds (integration) | The failure path is exercised at two layers. |

## Not browser-verified

- None

## Scenarios for review

None.
