'use client'

import * as React from 'react'
import { Plus } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Kanban, applyMove, kanbanFixtures, type KanbanColumn, type KanbanProps } from '@open-mercato/ui/blocks/kanban'
import { KeyValue, keyValueFixtures, type KeyValueItem } from '@open-mercato/ui/blocks/key-value'
import { Wizard } from '@open-mercato/ui/blocks/wizard'
import { wizardFixtures } from '@open-mercato/ui/blocks/wizard/fixtures'
import type { WizardProps } from '@open-mercato/ui/blocks/contracts/wizard'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { useLocalizeBlockExample } from './localize-block-example'

export function EditableKeyValueExample() {
  const localize = useLocalizeBlockExample()
  const [items, setItems] = React.useState<KeyValueItem[]>(() => localize(keyValueFixtures.editable.items))
  return (
    <KeyValue
      {...localize(keyValueFixtures.editable)}
      items={items}
      onEdit={async (key, value) => {
        setItems((current) => current.map((item) => item.key === key ? { ...item, value } : item))
      }}
    />
  )
}

export function KanbanBoardExample({ initial }: { initial: 'default' | 'reorderable' }) {
  const fixture = kanbanFixtures[initial]
  const [columns, setColumns] = React.useState<KanbanColumn[]>(fixture.columns)
  return (
    <KanbanFixtureExample
      fixture={{
        ...fixture,
        columns,
        onMove: async (cardId, toColumnId, toIndex) => {
          setColumns((current) => applyMove(current, cardId, toColumnId, toIndex))
        },
      }}
    />
  )
}

export function KanbanFixtureExample({ fixture }: { fixture: KanbanProps }) {
  const t = useT()
  const localize = useLocalizeBlockExample()
  const { canMove, emptyColumn, columnFooter } = fixture
  const addDealLabel = localize('Add deal')
  return (
    <Kanban
      {...localize(fixture)}
      canMove={canMove ? (cardId, columnId) => localize(canMove(cardId, columnId)) : undefined}
      emptyColumn={emptyColumn ? column => localize(emptyColumn(column)) : undefined}
      columnFooter={columnFooter ? column => (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="w-full justify-start"
          aria-label={t('design_system.gallery.blockExamples.addDealToColumn', 'Add deal: {column}', { column: column.title })}
        >
          <Plus aria-hidden />
          {addDealLabel}
        </Button>
      ) : undefined}
    />
  )
}

const pages = [wizardFixtures.firstStep, wizardFixtures.middleStep, wizardFixtures.lastStep]

const wizardFields: Record<string, Array<{ id: string; label: string; value: string }>> = {
  details: [
    { id: 'name', label: 'Product name', value: 'Ergonomic office chair' },
    { id: 'sku', label: 'SKU', value: 'CHR-2041' },
  ],
  pricing: [
    { id: 'price', label: 'Net price', value: '249.00' },
    { id: 'tax', label: 'Tax rate', value: '23%' },
  ],
  review: [
    { id: 'channel', label: 'Sales channel', value: 'Online store' },
    { id: 'publish', label: 'Publish date', value: '2026-12-01' },
  ],
}

function WizardExampleFields({ stepId }: { stepId: string }) {
  const localize = useLocalizeBlockExample()
  const prefix = React.useId()
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
      {wizardFields[stepId]?.map(field => (
        <div key={field.id} className="flex flex-col gap-2">
          <Label htmlFor={prefix + field.id}>{localize(field.label)}</Label>
          <Input id={prefix + field.id} defaultValue={localize(field.value)} />
        </div>
      ))}
    </div>
  )
}

export function WizardFixtureExample({ fixture, fieldsStep }: { fixture: WizardProps; fieldsStep: string }) {
  const localize = useLocalizeBlockExample()
  return <Wizard {...localize(fixture)}><WizardExampleFields stepId={fieldsStep} /></Wizard>
}

type WizardStart = 'firstStep' | 'middleStep' | 'lastStep' | 'selectable'

export function WizardNavigationExample({ initial }: { initial: WizardStart }) {
  const t = useT()
  const localize = useLocalizeBlockExample()
  const [activeStepId, setActiveStepId] = React.useState<string>(wizardFixtures[initial].activeStepId)
  const [finished, setFinished] = React.useState(false)
  const activeIndex = pages.findIndex((page) => page.activeStepId === activeStepId)
  const page = pages[activeIndex]

  if (finished) {
    return (
      <div className="space-y-3">
        <p role="status">{t('design_system.gallery.wizard.finished')}</p>
        <Button onClick={() => {
          setActiveStepId(pages[0].activeStepId)
          setFinished(false)
        }}>{t('design_system.gallery.wizard.restart')}</Button>
      </div>
    )
  }

  return (
    <Wizard
      {...localize(page)}
      onNext={async () => {
        setActiveStepId(pages[activeIndex + 1].activeStepId)
        return true
      }}
      onBack={() => setActiveStepId(pages[activeIndex - 1].activeStepId)}
      onStepSelect={initial === 'selectable' ? setActiveStepId : undefined}
      onFinish={async () => setFinished(true)}
    >
      {pages.map((step) => (
        <div key={step.activeStepId} hidden={step.activeStepId !== activeStepId}>
          <WizardExampleFields stepId={step.activeStepId} />
        </div>
      ))}
    </Wizard>
  )
}
