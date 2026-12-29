import type { Locator, Page } from "@playwright/test";
import { customerTest, expect, test } from "../../fixtures";
import { SiteHeader } from "../../pages/site-header";

/**
 * FD-3: the shared header's layout at phone portrait widths and on desktop.
 *
 * Agreed mobile layout: two rows. The logo and the account controls share the
 * first row; Home / Services / About fill the second. Nothing is clipped and
 * the page never scrolls horizontally. On desktop everything stays on one row.
 *
 * The suite's project is Desktop Chrome, so the phone tests set a portrait
 * phone viewport (with mobile viewport-meta handling and touch) themselves.
 */

/** Narrow portrait phones: small Android, iPhone SE, current iPhone. */
const PHONE_VIEWPORTS = [
  { width: 360, height: 800 },
  { width: 375, height: 667 },
  { width: 390, height: 844 },
] as const;

const phone = (viewport: { width: number; height: number }) => ({
  viewport,
  isMobile: true,
  hasTouch: true,
  deviceScaleFactor: 3,
});

type Box = { x: number; y: number; width: number; height: number };

async function boxOf(locator: Locator): Promise<Box> {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  expect(box, "The control should have a layout box").not.toBeNull();
  return box as Box;
}

const centerY = (box: Box) => box.y + box.height / 2;

/** Every control is fully inside the viewport, and the page has no horizontal scroll. */
async function expectNoClippingOrHorizontalScroll(page: Page, controls: Locator[]): Promise<void> {
  const viewportWidth = page.viewportSize()?.width ?? 0;
  for (const control of controls) {
    const box = await boxOf(control);
    expect(box.x, "A header control starts off-screen").toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, "A header control is cut off on the right").toBeLessThanOrEqual(
      viewportWidth + 0.5,
    );
  }
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, "The page scrolls horizontally").toBeLessThanOrEqual(0);
}

/** Row 1: logo + account controls. Row 2: the primary navigation, on one line. */
async function expectTwoRowPhoneLayout(header: SiteHeader, accountControls: Locator[]): Promise<void> {
  const logo = await boxOf(header.logo);
  let firstRowBottom = logo.y + logo.height;

  for (const control of accountControls) {
    const box = await boxOf(control);
    expect(centerY(box), "Account controls should share the logo's row").toBeGreaterThan(logo.y);
    expect(centerY(box), "Account controls should share the logo's row").toBeLessThan(
      logo.y + logo.height,
    );
    expect(box.x, "Account controls should sit to the right of the logo").toBeGreaterThanOrEqual(
      logo.x + logo.width,
    );
    firstRowBottom = Math.max(firstRowBottom, box.y + box.height);
  }

  const navBoxes = await Promise.all(header.navLinks.map(boxOf));
  for (const box of navBoxes) {
    expect(box.y, "The primary navigation should be below the logo row").toBeGreaterThanOrEqual(
      firstRowBottom - 1,
    );
    expect(Math.abs(box.y - navBoxes[0].y), "The primary navigation should fit on one row").toBeLessThan(2);
  }

  // Nothing else in the header sits below the navigation row (no third row).
  const headerBox = await boxOf(header.root);
  const navBottom = Math.max(...navBoxes.map((box) => box.y + box.height));
  expect(headerBox.y + headerBox.height - navBottom, "The header has an extra row").toBeLessThan(
    navBoxes[0].height,
  );
}

/** Desktop: logo, navigation and account controls on a single row. */
async function expectSingleRowDesktopLayout(header: SiteHeader, accountControls: Locator[]): Promise<void> {
  const logo = await boxOf(header.logo);
  for (const control of [...header.navLinks, ...accountControls]) {
    const box = await boxOf(control);
    expect(centerY(box), "Desktop header controls should share one row").toBeGreaterThan(logo.y);
    expect(centerY(box), "Desktop header controls should share one row").toBeLessThan(
      logo.y + logo.height,
    );
  }
}

for (const viewport of PHONE_VIEWPORTS) {
  customerTest.describe(`signed-in header at ${viewport.width}px portrait`, { tag: ["@smoke", "@auth"] }, () => {
    customerTest.use(phone(viewport));

    customerTest(
      "keeps Dashboard and the account menu beside the logo, above the navigation",
      async ({ page }) => {
        const header = new SiteHeader(page);
        await page.goto("/customer");
        await expect(page.getByRole("heading", { name: "Welcome, E2E" })).toBeVisible();
        await expect(header.accountMenuTrigger).toBeVisible();

        const accountControls = [header.dashboard, header.accountMenuTrigger];
        await expectTwoRowPhoneLayout(header, accountControls);
        await expectNoClippingOrHorizontalScroll(page, [header.logo, ...header.navLinks, ...accountControls]);
      },
    );
  });

  test.describe(`signed-out header at ${viewport.width}px portrait`, { tag: "@smoke" }, () => {
    test.use(phone(viewport));

    test("keeps My account beside the logo and opens sign-in", async ({ page }) => {
      const header = new SiteHeader(page);
      await page.goto("/");
      await expect(header.signIn).toBeVisible();

      await expectTwoRowPhoneLayout(header, [header.signIn]);
      await expectNoClippingOrHorizontalScroll(page, [header.logo, ...header.navLinks, header.signIn]);

      await header.signIn.click();
      await expect(page).toHaveURL(/\/sign-in\/?(?:[?#]|$)/);
    });
  });
}

customerTest.describe("signed-in phone header controls", { tag: ["@smoke", "@auth"] }, () => {
  customerTest.use(phone(PHONE_VIEWPORTS[0]));

  customerTest("Dashboard, the account menu and the primary links all work", async ({ page }) => {
    const header = new SiteHeader(page);
    await page.goto("/");

    await header.services.click();
    await expect(page).toHaveURL(/\/services$/);
    await header.about.click();
    await expect(page).toHaveURL(/\/about$/);
    await header.home.click();
    await expect(page).toHaveURL(/\/$/);

    // /dashboard sends a customer to the customer dashboard.
    await header.dashboard.click();
    await expect(page).toHaveURL(/\/customer$/);
    await expect(page.getByRole("heading", { name: "Welcome, E2E" })).toBeVisible();

    // The avatar opens Clerk's account menu. Nothing in it is used: signing
    // out would end the session this worker's other tests share.
    await header.accountMenuTrigger.click();
    await expect(page.locator(".cl-userButtonPopoverCard")).toBeVisible();
    await expect(page.getByRole("button", { name: /Manage account/i })).toBeVisible();
  });
});

customerTest.describe("signed-in desktop header", { tag: ["@smoke", "@auth"] }, () => {
  customerTest("keeps the logo, navigation, Dashboard and account menu on one row", async ({ page }) => {
    const header = new SiteHeader(page);
    await page.goto("/customer");
    await expect(header.accountMenuTrigger).toBeVisible();

    await expectSingleRowDesktopLayout(header, [header.dashboard, header.accountMenuTrigger]);
  });
});

test.describe("signed-out desktop header", { tag: "@smoke" }, () => {
  test("keeps the logo, navigation and sign-in control on one row", async ({ page }) => {
    const header = new SiteHeader(page);
    await page.goto("/");
    await expect(header.signIn).toBeVisible();

    await expectSingleRowDesktopLayout(header, [header.signIn]);
  });
});
