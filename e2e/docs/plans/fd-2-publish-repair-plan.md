# FD-2: Publish a diagnosis and proposed repair (In Review -> Plan Ready): Test Plan

Status: **Revised draft, partly browser-verified. For review; do not generate tests until approved.**
Source of truth: Jira FD-2 (AC1-AC4), https://cesarnaja.atlassian.net/browse/FD-2. Branch: `claude/fd-2-47896324523-1`
(HEAD `5c86948` = PR #8 head). Scope: only In Review -> Plan Ready. Approval/decline, estimates, notifications and
starting the repair are out of scope; publishing does not authorize the repair.

## Decisions applied (from review)

1. **Split the long spec by behavior.** One end-to-end journey keeps publish + persistence + owner view together.
   Validation and the retry test (if any) each get their own seeded request so they fail independently.
2. **2,000-character boundary stays in unit tests** (`schema.test.ts`). The browser suite does **not** assert the
   customer intro copy exactly. It focuses on: can the technician publish, and can the customer see both fields.
3. **P8: keep integration/component coverage for failed save.** A browser retry test is recommended only if the
   intended save-error state is reliably reachable and both inputs are confirmed to survive. A network abort alone
   does not verify the Firestore save-error path.

## Verification session (what was actually run)

- Environment: `npm run emulators:e2e` (Firestore emulator on 127.0.0.1:8086, project `demo-fix-district-e2e`) and
  the isolated test app on port 3100, started by `planner_setup_page`. Seeds: `seed.technician.spec.ts` then
  `seed.customer.spec.ts`. Disposable E2E accounts and synthetic data only; no live Firebase.
- Driven with the `playwright-test` MCP server (`planner_setup_page`, `browser_run_code_unsafe`, `browser_click`,
  `browser_navigate`). Dev-mode server ("Cache disabled" badge), not a production build.
- The planner supports **one seeded role per session**, so the technician and the *owning* customer of the same
  request could not be driven together. Owner-view scenarios (P3) are therefore only partly observed.

## Conventions and seeds

- Seeds: `e2e/planner/seeds/seed.customer.spec.ts`, `seed.technician.spec.ts`, `seed.spec.ts` (signed out).
  Scenarios needing both roles use the `customerPage`, `otherCustomerPage`, `technicianPage` fixtures in one
  generated test.
- Disposable accounts; find records by unique marker in the model name, never by count/position. Write
  preconditions with the `seed` fixture (owner = disposable customer), not through the UI, except where the UI step
  is the subject of the test.
- Selector notes observed live:
  - Status: `dt` "Status" followed by `dd` (use a `fact(page, "Status")`-style helper).
  - Form fields: textareas labelled "What we found" and "Proposed repair" (accessible name has a trailing
    "REQUIRED" marker, so use substring/regex or the existing helper). `maxLength` is 2000 on both. They are **not**
    native `required`/`aria-required`; validation is custom.
  - Button: "Publish repair plan". Success view: region "Repair plan" with sub-regions per field.
  - **Pitfall:** `getByLabel('What we found')` also matches the *published* "What we found" sub-region
    (labelled-by heading). After publication, assert absence of the form with the **button** or `getByRole('textbox')`,
    not `getByLabel`.
  - Errors appear in a single `role="alert"`; fields get `aria-invalid="true"`.

---

## Scenarios (grouped into the proposed specs)

### Spec A: Publish journey (end to end, one seeded request)

**P1 Technician publishes on an In Review repair (AC2). Browser-verified.**
Observed: Submitted detail page shows only "Start review". After "Start review", status "In Review" and a "Repair
plan" section: intro "The customer sees both fields once you publish. Publishing does not authorize the repair.",
two textareas ("Up to 2,000 characters" hint), "Publish repair plan" button. Publishing replaced the form with the
"Repair plan" region ("Published <date>", both texts), status "Plan Ready", no alert, publish button gone.
Not observed: the transient "Publishing..." pending state (covered by `publish-plan-form.test.tsx`).

**P2 Technician sees saved plan and status after refresh (AC2). Browser-verified.**
Reload showed "Plan Ready" and the full plan; queue row on `/technician` showed "PLAN READY".

**P3 Owner sees nothing before, plan after publish and reload (AC3). Partly verified.**
Verified: the owning customer's *Submitted* repair page has no textboxes and no publish button.
Unverified (needs the multi-role fixture in one test): owner's In Review page has no plan; after technician publishes
and the owner reloads, status "Plan Ready" and **both fields** visible; "My repairs" row shows "Plan Ready".
Assert only status text and both field texts (per decision 2). Do not assert the intro line verbatim. Optionally
assert there is no publish control for the customer.
Observe-and-record at generation time: whether the plan shows without a hard reload (the action revalidates customer
paths); AC only promises "after refreshing".

**P4 Non-owner customer cannot read the plan (AC3). Browser-verified (post-publication).**
Customer D opened `/customer/repairs/<published id>`: heading "PAGE NOT FOUND", no plan text, no model text; D's
`/customer` list did not contain the request. Note: response is HTTP **200** with a not-found view in the dev server,
so assert on the page content, not on status code. Pre-publication non-owner is unverified; add as one assertion in
the journey (same seeded request).

### Spec B: Validation (own seeded In Review request) - AC1

**P7 Blank and whitespace-only input. Browser-verified.**
All results with status unchanged:
- Both empty: one alert "Please fix the following before publishing:" listing "What we found: Describe what you
  found." and "Proposed repair: Describe the repair you propose."; both fields `aria-invalid="true"`.
- Found filled, Proposed whitespace/newline/tab: only "Proposed repair: Describe the repair you propose."; typed
  text kept.
- Found whitespace, Proposed filled: only "What we found: Describe what you found."; typed text kept.
- Both whitespace-only: both errors.
- After reload: still "In Review", no "Repair plan" region, fields empty.
Not browser-checked, by design: 2,001-character rejection (unit, `schema.test.ts`; the textarea `maxLength` blocks it).
Not observed: customer view after rejected submit (add one assertion: owner still sees "In Review" and no plan if
the fixture allows; otherwise integration).

### Spec C: Access restrictions (separate seeded requests) - AC3, AC2

**P5 Customer cannot publish. Partly verified.**
Verified: customer's own Submitted detail has no form/button. A customer opening `/technician/repairs/<id>` (both a
Submitted and a Plan Ready repair, including one they do not own) gets **"ERROR 403 / ACCESS DENIED"** (HTTP 200 in
dev), with no plan text.
Unverified in browser (not run this session): replay of the publish Server Action as a customer and as signed-out;
technician replay as the control. Keep as in the existing spec step; capture the `next-action` header at runtime.

**P6 Submitted repair cannot skip to Plan Ready (AC2). Partly verified.**
Verified: a Submitted repair shows **no** plan fields and no "Publish repair plan" button for the technician.
Unverified: rejection of a replayed publish against a Submitted repair, and the stale-tab case; both go to
integration (`plan-action.test.ts`, `store.test.ts`) with an optional replay assertion in Spec C.

### Spec D: Failed save and retry (own seeded request) - AC4. See P8 below.

**P8 Failed save keeps In Review, plan unpublished, inputs preserved, retry works (AC4).**

What was tried and observed:
- Server-returned save-error state reached by changing the hidden `repairId` field to an invalid value before
  submitting (the action returns its generic "plan save failed" result with the typed values). Observed: alert "The
  repair plan was not published. We couldn't publish the repair plan. The repair is still In Review and nothing was
  shared with the customer. Your text is kept below. Please try again."; status still **In Review**; **both textareas
  kept their text**; submit button enabled; no "Repair plan" region.
- React reset the form's hidden `repairId` back to the original value after the failure. Clicking "Publish repair plan"
  again **without retyping** succeeded: "Plan Ready", same text, persisted after reload, queue row "PLAN READY".
- No browser path to a **real Firestore write failure** exists, and that path was **not** exercised. A network abort
  or 500 via route interception was not used: it is a transport failure, not the store's failure result, so it would
  not verify the intended path.

Assessment: the observed state is the real server action's error rendering, but it is reached by tampering with a
hidden field, which is a contrived trigger. It proves the form re-renders the error with preserved values and that
retry works without retyping. It does not prove that a Firestore failure leaves the repair In Review and
unpublished.

**Recommendation:** keep integration/component coverage as the proof for AC4 (`plan-action.test.ts`,
`store.test.ts` for the store failure/atomicity; `publish-plan-form.test.tsx` for kept text and retry). Add **no**
network-abort browser test. A browser retry test is *optional*; if the team wants one, make it a short, separate
spec with its own seeded request using the hidden-`repairId` trigger, asserting only: alert visible, status "In
Review", both textareas keep text, then retry succeeds without retyping and the status is "Plan Ready" after reload.
Label it clearly as a form-error-state test, not a database-failure test. **Needs your decision.**

---

## Unverified in the browser, and suggested test layer

| Item | Why not browser-safe/reliable | Layer |
| --- | --- | --- |
| Store write failure leaves In Review/unpublished, returns the text | Needs Firestore to fail mid-transaction | Integration (`plan-action.test.ts`, `store.test.ts`) |
| Atomicity (status + plan together), concurrent double publish | Race / transaction semantics | Integration (`store.test.ts`) |
| Posted `status`/owner fields ignored | Not reachable via UI | Integration (`plan-action.test.ts`) |
| 2,000-char limits, trimming, control characters | `maxLength` blocks input; cheap | Unit (`schema.test.ts`) |
| Form keeps text, disables button, blocks blank send, pending state | Component behavior | Unit (`publish-plan-form.test.tsx`) |
| Customer 403 vs redirect per server operation | Needs mocked Clerk sessions | Integration (`server.test.ts`) |
| Malformed stored plan, plan text on non-Plan-Ready record never shown | Needs hand-crafted data | Integration (`store.test.ts`) |
| Owner sees both fields after publication and reload | Needs technician and owner in one run; planner has one role per session | Generated test with `customerPage` + `technicianPage` fixtures |
| Server-action replay (customer, signed-out, Submitted target) | Not run this session | Existing spec steps / integration |
| Stale second tab after publication | Not run this session | Integration |

## Comparison with existing tests (PR #8 and regression suite)

PR #8 adds `e2e/tests/repairs/technician-publish-plan.spec.ts` (one long 10-step browser test),
`tests/integration/{plan-action,server,store}.test.ts` additions, `tests/unit/{publish-plan-form,schema}.test.*`.
Regression suite reused: `technician-start-review.spec.ts`, `customer-no-technician-access.spec.ts`,
`customer-isolation-detail-list.spec.ts`, `technician-sees-customer-request.spec.ts`, smoke specs.

| Scenario | Recommendation | Existing coverage and reasoning |
| --- | --- | --- |
| P1 publish | **Revise** `technician-publish-plan.spec.ts` (split) | Existing step 5 covers publish and Plan Ready with both texts. Move it, with P2, P3 and the pre/post non-owner check, into a standalone journey test with its own seed. |
| P2 technician refresh | **Revise** (moves with P1) | Existing step 6 (reload + queue row), unchanged behavior; verified live. |
| P3 owner before / after / reload | **Revise** (moves with P1) | Existing steps 4 and 7 already assert owner views. Drop any exact intro-copy assertion (decision 2); assert status and both field texts after reload. |
| P4 non-owner | **Revise** (small, journey spec) | Existing step 8 plus `customer-isolation-detail-list.spec.ts`. Add the pre-publication non-owner assertion. Assert content, not HTTP status (observed 200 + not-found view). |
| P5 customer/signed-out cannot publish | **Revise** into its own access spec | Existing steps 9-10 are good but share state with earlier steps; give them their own seed. Add a customer opening `/technician/repairs/<Plan Ready id>`: expect Access denied and no plan text. `customer-no-technician-access.spec.ts` only covers Submitted; extend it or add one assertion here. |
| P6 Submitted cannot skip | **Revise** (access spec) | Browser proves only that the Submitted page has no form (verified live). Add a replayed publish against a Submitted repair from the same captured action; rejection logic itself stays in integration. |
| P7 blank/whitespace | **Revise** into its own validation spec | Existing step 3 covers one case. Add the other three observed cases (only Proposed filled, both empty, both whitespace) and a reload assertion; own seed so it fails independently. |
| P8 failed save + retry | **Keep** integration/component coverage; browser test **optional** | See P8 assessment. Do not add a network-abort test. If approved, add a separate short form-error-state spec; otherwise nothing new in the browser. |

Structure: current single 10-step test makes every scenario depend on earlier steps. Proposed specs:
(A) publish journey, (B) validation, (C) access/replay, (D, only if approved) form error + retry. Each seeds its own
request via the `seed` fixture.

### Clerk isolation regression workflow

`.github/workflows/clerk-isolation-regression.yml` provisions a temporary Clerk app and runs the **full** Playwright
suite (`npm run test:run`) in build mode, so the FD-2 specs and reused FD-1/customer specs run there.
- Direct `pull_request` trigger is limited by `if:` to head branch `fix/clerk-test-isolation`, so PR #8 only gets it
  through `workflow_call` from `jira-claude.yml` (`head_sha` input). Confirm that is intended.
- New/split specs must use the shared fixtures (no fixed Clerk identities or ports).
- Emulator/E2E config requires Java 21 and the Firestore emulator.

## Acceptance criteria vs observed behavior

| AC | Finding |
| --- | --- |
| AC1 | **Matches (observed).** Labels, both required, blank and whitespace rejected with named messages, status stays In Review, after reload no plan. Differences: fields are not native `required`; validation message is a combined alert; extra 2,000-character limit not in the AC (unit-covered). |
| AC2 | **Matches (observed).** Publish moves In Review -> Plan Ready with both fields; technician sees plan and status after reload and in the queue. Submitted page offers no publish form (observed). Replayed publish on a Submitted repair is **unverified**. Extra: repeat publish on Plan Ready is rejected per code (not observed live). |
| AC3 | **Partly observed.** Non-owner gets a Not Found view with no plan text and no list entry; customer opening the technician page gets Access Denied (both HTTP 200 in dev, content-based). Owner seeing both fields after reload was **not** observed (single-role session). Customer intro line is extra to the AC; not asserted in e2e. |
| AC4 | **Partly observed.** Server-returned error state keeps In Review, shows an error, preserves both inputs, and retry works without retyping. This was reached via a tampered hidden field, not a real Firestore failure, which remains **unverified** at the browser layer and covered in integration. The error copy is richer than the AC. |
| Other | Dev-server note: not-found and 403 views are served with HTTP 200 here; confirm status codes in a production build before asserting them. Publish also revalidates customer paths, so a customer may see the plan without a hard refresh (not a defect). The disposable records created in this session live only in the emulator and are discarded on emulator restart. |

## Remaining questions for review

1. Do you want the optional form-error-state browser spec (hidden `repairId` trigger), or keep AC4 purely at the
   integration/component layer?
2. OK to verify P3's owner view and P5/P6 replays during test generation, using the multi-role fixtures, since the
   planner can only drive one role at a time?
3. Should status-code assertions (200 vs 404/403) be checked against a production build before being written into
   any spec?
