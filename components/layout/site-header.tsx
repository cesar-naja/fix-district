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
      {/* On phones the navigation spans its own row below the logo and account controls. */}
      <Container className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 py-3 max-sm:px-3 sm:flex sm:flex-wrap sm:justify-between sm:gap-x-6">
        <Link
          href="/"
          aria-label={`${SITE.name}, home`}
          className="-ml-1 justify-self-start rounded-sm p-1"
        >
          <Wordmark />
        </Link>
        <div className="contents sm:flex sm:w-auto sm:flex-wrap sm:items-center sm:justify-end sm:gap-x-8 sm:gap-y-1">
          <nav
            aria-label="Primary"
            className="col-span-2 row-start-2 -ml-2 sm:ml-0"
          >
            <Suspense>
              <NavLinks items={NAV_ITEMS} />
            </Suspense>
          </nav>
          {/* Reserves the control's height while Clerk resolves the session. */}
          <div className="flex min-h-11 items-center">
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
