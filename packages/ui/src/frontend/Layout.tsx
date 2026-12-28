import * as React from 'react'
import { FlashMessages } from '../backend/FlashMessages'

export function FrontendLayout({ header, footer, children }: { header?: React.ReactNode; footer?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="min-h-svh flex flex-col">
      <FlashMessages />
      {header ? <div className="border-b bg-background/80">{header}</div> : null}
      <div className="flex min-h-0 flex-1 flex-col">{children}</div>
      {footer ? <div className="border-t bg-background/80 empty:hidden">{footer}</div> : null}
    </div>
  )
}
