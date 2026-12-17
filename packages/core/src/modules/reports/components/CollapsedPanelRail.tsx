"use client"

import * as React from 'react'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { PanelLeftOpen } from 'lucide-react'

/** Rail shown in place of a collapsed side panel (report builder fields, dashboard "Add tile"): one button that expands it again. */
export function CollapsedPanelRail({ onExpand, label, testId, railTestId }: { onExpand: () => void; label: string; testId: string; railTestId: string }) {
  return (
    <div className="flex items-start lg:flex-col" data-testid={railTestId}>
      <IconButton
        type="button"
        variant="outline"
        size="sm"
        onClick={onExpand}
        aria-label={label}
        aria-expanded={false}
        data-testid={testId}
      >
        <PanelLeftOpen className="size-4" aria-hidden />
      </IconButton>
    </div>
  )
}
