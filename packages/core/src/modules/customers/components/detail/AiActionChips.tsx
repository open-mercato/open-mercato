'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { AiIcon } from '@open-mercato/ui/ai/AiIcon'
import { Button } from '@open-mercato/ui/primitives/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@open-mercato/ui/primitives/tooltip'
import { AI_TIMELINE_ACTIONS_BY_TYPE, resolveAiActions } from './aiActionCatalog'

export type AiActionChipSize = 'compact' | 'sm'

interface AiActionChipsProps {
  activityType: string
  chipSize?: AiActionChipSize
  leading?: React.ReactNode
}

const CHIP_CLASS_NAMES: Record<AiActionChipSize, string> = {
  compact:
    'h-auto gap-1 rounded-sm border-dashed bg-card px-1.5 py-0.5 text-overline font-medium text-muted-foreground/70 shadow-none hover:border-muted-foreground hover:text-foreground',
  sm: 'border-dashed text-muted-foreground shadow-none hover:border-muted-foreground hover:text-foreground',
}

const CHIP_ICON_CLASS_NAMES: Record<AiActionChipSize, string> = {
  compact: 'size-2.5 shrink-0',
  sm: 'size-3 shrink-0',
}

export function AiActionChips({ activityType, chipSize = 'compact', leading }: AiActionChipsProps) {
  const t = useT()
  const actions = resolveAiActions(activityType, AI_TIMELINE_ACTIONS_BY_TYPE)

  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-overline font-bold text-muted-foreground/70">
          {t('customers.ai.prefix', 'AI:')}
        </span>
        {leading}
        {actions.map((action) => (
          <Tooltip key={action.key}>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={CHIP_CLASS_NAMES[chipSize]}
              >
                <AiIcon className={CHIP_ICON_CLASS_NAMES[chipSize]} />
                {t(action.i18nKey, action.fallback)}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="text-xs">
              {t('customers.ai.comingSoon', 'Coming soon')}
            </TooltipContent>
          </Tooltip>
        ))}
      </div>
    </TooltipProvider>
  )
}
