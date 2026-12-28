import * as React from 'react'

const LINK_BASE = 'rounded-sf-badge underline underline-offset-4 outline-none focus-visible:shadow-focus'
export const ACCOUNT_LINK = `${LINK_BASE} text-sf-body`
export const ACCOUNT_LINK_SMALL = `${LINK_BASE} text-sf-body-sm`

/** Narrow centred column of the sign-in, sign-up and password pages. The title takes focus when a step replaces the form. */
export function AccountFrame({ title, titleRef, children }: { title: string; titleRef?: React.Ref<HTMLHeadingElement>; children: React.ReactNode }) {
  return (
    <section className="mx-auto flex w-full max-w-sm flex-col gap-6 px-sf-gutter-sm py-10 sm:px-0 lg:py-20">
      <h1 ref={titleRef} tabIndex={titleRef ? -1 : undefined} className="rounded-sf-badge text-sf-display-s outline-none focus-visible:shadow-focus">{title}</h1>
      {children}
    </section>
  )
}

/** One row of the account page: the section name on the left, its content on the right from `lg` up. */
export function AccountSection({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={id} className="grid gap-5 border-t border-border py-8 lg:grid-cols-[14rem_minmax(0,24rem)] lg:gap-10 lg:py-10">
      <h2 id={id} className="text-sf-title-sm">{title}</h2>
      <div className="flex flex-col gap-5">{children}</div>
    </section>
  )
}
