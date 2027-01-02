"use client"

import * as React from 'react'
import NextLink from 'next/link'

type ShellLinkProps = Omit<React.ComponentProps<typeof NextLink>, 'prefetch'>

export function ShellLink({ href, onMouseEnter, onFocus, ...props }: ShellLinkProps) {
  const [intendedHref, setIntendedHref] = React.useState<typeof href | null>(null)
  return (
    <NextLink
      {...props}
      href={href}
      prefetch={intendedHref === href ? null : false}
      onMouseEnter={event => {
        setIntendedHref(href)
        onMouseEnter?.(event)
      }}
      onFocus={event => {
        setIntendedHref(href)
        onFocus?.(event)
      }}
    />
  )
}
