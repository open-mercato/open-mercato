import type { ReactNode } from 'react'
import Link from 'next/link'
import { ChevronRight } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { cn } from '@open-mercato/shared/lib/utils'
import { ContentAccountMenu } from './ContentAccountMenu'

type BreadcrumbItem = {
  label: string
  href?: string
}

export type ContentLayoutLabels = {
  account?: string
  profile?: string
  settings?: string
  logout?: string
  home?: string
  login?: string
  terms?: string
  privacy?: string
  goHomeAriaLabel?: string
  footerCopyright?: string
}

export type ContentLayoutProps = {
  isAuthenticated?: boolean
  title: string
  intro?: ReactNode
  breadcrumb?: BreadcrumbItem[]
  siteName?: string | null
  labels?: ContentLayoutLabels
  banner?: ReactNode
  children: ReactNode
}

export function ContentLayout({
  isAuthenticated = false,
  title,
  intro,
  breadcrumb,
  siteName,
  labels,
  banner,
  children,
}: ContentLayoutProps) {
  const displaySiteName = siteName?.trim() || 'Service'
  const homeLabel = labels?.home ?? 'Home'
  const loginLabel = labels?.login ?? 'Login'
  const termsLabel = labels?.terms ?? 'Terms'
  const privacyLabel = labels?.privacy ?? 'Privacy'
  const goHomeAria = labels?.goHomeAriaLabel ?? `Go to the ${displaySiteName} home page`
  const copyrightText =
    labels?.footerCopyright ?? `© ${new Date().getFullYear()} ${displaySiteName}. All rights reserved.`

  return (
    <div className="flex min-h-svh flex-col bg-muted/30">
      <header className="border-b bg-background/80 backdrop-blur supports-[backdrop-filter]:bg-background/80">
        <div className="mx-auto flex w-full max-w-screen-lg items-center justify-between px-6 py-4">
          <Link
            href="/"
            className="flex items-center gap-3 text-foreground transition-colors duration-150 hover:text-primary"
            aria-label={goHomeAria}
          >
            <span className="text-base font-semibold tracking-tight">{displaySiteName}</span>
          </Link>
          <nav aria-label="Primary" className="flex items-center gap-2">
            <Button asChild variant="ghost" size="sm">
              <Link href="/">{homeLabel}</Link>
            </Button>
            {isAuthenticated ? (
              <ContentAccountMenu labels={{
                account: labels?.account ?? 'Account',
                profile: labels?.profile ?? 'Profile',
                settings: labels?.settings ?? 'Settings',
                logout: labels?.logout ?? 'Logout',
              }} />
            ) : (
              <Button asChild size="sm">
                <Link href="/login">{loginLabel}</Link>
              </Button>
            )}
          </nav>
        </div>
      </header>

      <main className="flex-1">
        <div className="mx-auto flex w-full max-w-screen-lg flex-col gap-6 px-6 py-10 sm:py-16">
          {breadcrumb && breadcrumb.length > 0 ? (
            <nav aria-label="Breadcrumb" className="text-sm text-muted-foreground">
              <ol className="flex flex-wrap items-center gap-2">
                {breadcrumb.map((item, index) => (
                  <li key={`${item.label}-${index}`} className="flex items-center gap-2">
                    {index > 0 ? <ChevronRight className="size-3.5 text-border" aria-hidden="true" /> : null}
                    {item.href ? (
                      <Link className="transition-colors duration-150 hover:text-foreground" href={item.href}>
                        {item.label}
                      </Link>
                    ) : (
                      <span className="font-medium text-foreground">{item.label}</span>
                    )}
                  </li>
                ))}
              </ol>
            </nav>
          ) : null}

          {banner ? <div>{banner}</div> : null}

          <section className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
            <header className="border-b border-border bg-background/80 px-6 py-8 sm:px-10">
              <div className="flex flex-col gap-2">
                <h1 className="text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">{title}</h1>
                {intro ? (
                  typeof intro === 'string' ? (
                    <p className="text-sm text-muted-foreground">{intro}</p>
                  ) : (
                    <div className="text-sm text-muted-foreground">{intro}</div>
                  )
                ) : null}
              </div>
            </header>
            <div className="px-6 py-8 sm:px-10">
              <article
                className={cn(
                  'prose prose-lg prose-slate max-w-none dark:prose-invert',
                  'prose-headings:font-semibold prose-headings:text-foreground',
                  'prose-a:font-medium prose-a:text-primary prose-a:underline',
                  'prose-li:marker:text-muted-foreground',
                  '[&_h2]:mt-12 [&_h2]:mb-5 [&_h2]:text-2xl [&_h2]:border-b [&_h2]:border-border [&_h2]:pb-3',
                  '[&_h3]:mt-8 [&_h3]:mb-3 [&_h3]:text-xl',
                  '[&_p]:mb-5 [&_p]:leading-relaxed [&_p+p]:mt-6',
                  '[&_ul]:my-5 [&_ol]:my-5 [&_li]:my-1.5',
                )}
              >
                {children}
              </article>
            </div>
          </section>
        </div>
      </main>

      <footer className="border-t border-border bg-background/80 backdrop-blur supports-[backdrop-filter]:bg-background/80">
        <div className="mx-auto flex w-full max-w-screen-lg flex-col gap-4 px-6 py-8 text-sm text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
          <Link
            href="/"
            className="flex items-center gap-2 text-muted-foreground transition-colors duration-150 hover:text-foreground"
            aria-label={displaySiteName}
          >
            <span className="font-medium text-foreground">{displaySiteName}</span>
          </Link>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <Link className="transition-colors duration-150 hover:text-foreground" href="/">
              {homeLabel}
            </Link>
            <Link className="transition-colors duration-150 hover:text-foreground" href={isAuthenticated ? '/backend/profile' : '/login'}>
              {isAuthenticated ? (labels?.profile ?? 'Profile') : loginLabel}
            </Link>
            <Link className="transition-colors duration-150 hover:text-foreground" href="/terms">
              {termsLabel}
            </Link>
            <Link className="transition-colors duration-150 hover:text-foreground" href="/privacy">
              {privacyLabel}
            </Link>
          </div>
          <p className="text-xs text-muted-foreground/80 sm:text-right">
            {copyrightText}
          </p>
        </div>
      </footer>
    </div>
  )
}

export default ContentLayout
