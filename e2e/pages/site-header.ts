import type { Locator, Page } from "@playwright/test";

/** The shared site header (components/layout/site-header.tsx). Locators only. */
export class SiteHeader {
  readonly root: Locator;
  readonly logo: Locator;
  readonly primaryNav: Locator;
  readonly home: Locator;
  readonly services: Locator;
  readonly about: Locator;
  /** Signed out only. */
  readonly signIn: Locator;
  /** Signed in only. */
  readonly dashboard: Locator;
  /**
   * Signed in only: Clerk's UserButton trigger. Clerk renders it, so it is
   * found by Clerk's stable public class (the one @clerk/testing uses), not by
   * a localized accessible name.
   */
  readonly accountMenuTrigger: Locator;

  constructor(readonly page: Page) {
    this.root = page.getByRole("banner");
    this.logo = this.root.getByRole("link", { name: "Fix District, home", exact: true });
    this.primaryNav = this.root.getByRole("navigation", { name: "Primary" });
    this.home = this.primaryNav.getByRole("link", { name: "Home", exact: true });
    this.services = this.primaryNav.getByRole("link", { name: "Services", exact: true });
    this.about = this.primaryNav.getByRole("link", { name: "About", exact: true });
    this.signIn = this.root.getByRole("link", { name: "My account", exact: true });
    this.dashboard = this.root.getByRole("link", { name: "Dashboard", exact: true });
    this.accountMenuTrigger = this.root.locator(".cl-userButtonTrigger");
  }

  get navLinks(): Locator[] {
    return [this.home, this.services, this.about];
  }
}
