import { Show, UserButton } from "@clerk/nextjs";
import Link from "next/link";
import { Suspense } from "react";
import { Wordmark } from "@/components/brand/wordmark";
import { Container } from "@/components/ui/container";
import { ButtonLink } from "@/components/ui/button-link";
import { NavLinks } from "@/components/layout/nav-links";
import { NAV_ITEMS, SITE } from "@/lib/site";

export function SiteHeader() {
  return (
    <header className="border-b border-line bg-paper">
      {/*
        Below `sm` the header is two rows: the logo with the account controls,
        then the primary navigation across the full width. The right-hand group
        is `display: contents` there, so the nav and account controls are laid
        out by this container (the nav is ordered last and fills its own row).
        From `sm` up the group is a flex row again, the original desktop layout.
      */}
      <Container className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3 sm:gap-x-6">
        <Link
          href="/"
          aria-label={`${SITE.name}, home`}
          className="-ml-1 rounded-sm p-1"
        >
          <Wordmark />
        </Link>
        <div className="contents sm:flex sm:w-auto sm:flex-wrap sm:items-center sm:justify-end sm:gap-x-8 sm:gap-y-1">
          <nav
            aria-label="Primary"
            className="order-last -ml-2 w-full sm:order-none sm:ml-0 sm:w-auto"
          >
            <Suspense>
              <NavLinks items={NAV_ITEMS} />
            </Suspense>
          </nav>
          {/* Reserves the control's height while Clerk resolves the session. */}
          <div className="ml-auto flex min-h-11 items-center sm:ml-0">
            <Suspense fallback={<div aria-hidden="true" className="h-11 w-11" />}>
              <Show when="signed-out">
                <ButtonLink href="/sign-in" size="compact">
                  My account
                </ButtonLink>
              </Show>
              {/* /dashboard sends each user to the page for their role; the pages enforce access themselves. */}
              <Show when="signed-in">
                <div className="flex items-center gap-2 sm:gap-3">
                  <ButtonLink
                    href="/dashboard"
                    variant="secondary"
                    size="compact"
                  >
                    Dashboard
                  </ButtonLink>
                  <UserButton />
                </div>
              </Show>
            </Suspense>
          </div>
        </div>
      </Container>
    </header>
  );
}
