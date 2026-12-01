"use client"
import type { ReactNode } from 'react'

type PortalCardProps = {
  children: ReactNode
  className?: string
}

/**
 * Portal-styled card container.
 * Clean card with subtle border and minimal shadow, matching the
 * Open Mercato design language.
 */
export function PortalCard({ children, className }: PortalCardProps) {
  return (
    <div className={`rounded-xl border bg-card p-5 sm:p-6 ${className ?? ''}`}>
      {children}
    </div>
  )
}

type PortalCardHeaderProps = {
  title: string
  description?: string
  label?: string
  action?: ReactNode
}

/**
 * Card header with optional uppercase label, title, description, and action slot.
 * Matches the section label pattern from the landing page (small caps, muted).
 */
export function PortalCardHeader({ title, description, label, action }: PortalCardHeaderProps) {
  return (
    <div className="mb-4 flex items-start justify-between gap-4">
      <div>
        {label ? (
          <p className="mb-1.5 text-overline font-medium uppercase tracking-widest text-muted-foreground/60">
            {label}
          </p>
        ) : null}
        <h3 className="text-base font-semibold tracking-tight">{title}</h3>
        {description ? (
          <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  )
}

type PortalStatRowProps = {
  label: string
  value: ReactNode
}

/**
 * Key-value row for displaying stats/info inside a PortalCard.
 * Uses the uppercase label style from the landing page's data fields.
 */
export function PortalStatRow({ label, value }: PortalStatRowProps) {
  return (
<<<<<<< HEAD
    <div className="flex items-center justify-between gap-4 py-2.5">
      <span className="text-overline font-medium uppercase tracking-wider text-muted-foreground/70">
=======
    <div className="flex min-w-0 flex-col items-start gap-1.5 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <span className="text-overline font-medium uppercase tracking-wider text-muted-foreground">
>>>>>>> 282bc002de (fix(auth): enforce password policy on credential creation (#8582))
        {label}
      </span>
      <span className="min-w-0 max-w-full break-words text-sm font-medium text-foreground sm:text-right">{value}</span>
    </div>
  )
}

/**
 * Divider between stat rows.
 */
export function PortalCardDivider() {
  return <div className="border-t" />
}
