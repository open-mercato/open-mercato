"use client"

import Link from 'next/link'
import { sanitizeRichTextHref } from '@open-mercato/shared/lib/html/sanitizeRichText'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  getMessageUiComponentRegistry,
} from '../../utils/typeUiRegistry'
import { getMessageObjectType } from '../../../lib/message-objects-registry'
import type { MessageAction, MessageDetail } from '../types'
import { toObjectAction } from '../utils'

type ObjectsPanelProps = {
  detail: MessageDetail
  canExecuteActions: boolean
  objectActionsByObjectId: Map<string, Map<string, MessageAction>>
  onExecuteAction: (action: MessageAction, payload?: Record<string, unknown>) => Promise<void>
}

export function MessageDetailObjectsSection(props: ObjectsPanelProps) {
  const t = useT()
  const messageUiRegistry = getMessageUiComponentRegistry()

  if ((props.detail.objects ?? []).length === 0) return null

  return (
    <section className="space-y-3 pl-4 py-2">
      <h2 className="text-base font-semibold">{t('messages.attachedObjects', 'Attached objects')}</h2>
      <div className="space-y-2">
        {(props.detail.objects ?? []).map((item) => {
          const componentKey = `${item.entityModule}:${item.entityType}`
          const DetailComponent = messageUiRegistry.objectDetailComponents[componentKey] ?? null
          const objectActions = props.objectActionsByObjectId.get(item.id)
          const objectType = getMessageObjectType(item.entityModule, item.entityType)

          if (DetailComponent) {
            const registeredActions = objectType?.actions ?? []
            const storedActions = Array.from(objectActions?.entries() ?? [])
            const actions = storedActions.length > 0
              ? storedActions.map(([actionId, action]) => toObjectAction(actionId, action))
              : registeredActions.filter((action) => !action.commandId)
            const navigationActions = objectType
              ? registeredActions
              : storedActions
                .filter(([, action]) => action.source === 'object')
                .map(([actionId, action]) => toObjectAction(actionId, action))
            const readOnlyLinks = props.canExecuteActions ? [] : navigationActions.flatMap((action) => {
              const href = sanitizeRichTextHref(action.href?.replaceAll('{entityId}', encodeURIComponent(item.entityId)))
              return href ? [{ ...action, href }] : []
            })

            return (
              <div key={item.id} className="space-y-2">
                <DetailComponent
                  entityId={item.entityId}
                  entityModule={item.entityModule}
                  entityType={item.entityType}
                  snapshot={item.snapshot ?? undefined}
                  previewData={item.preview ?? undefined}
                  actionRequired={item.actionRequired}
                  actionType={item.actionType ?? undefined}
                  actionLabel={item.actionLabel ?? undefined}
                  actionTaken={props.detail.actionTaken ?? null}
                  actionTakenAt={props.detail.actionTakenAt ? new Date(props.detail.actionTakenAt) : null}
                  actionTakenByUserId={props.detail.actionTakenByUserId ?? null}
                  actions={props.canExecuteActions ? actions : []}
                  icon={objectType?.icon}
                  onAction={async (actionId, payload) => {
                    const action = objectActions?.get(actionId)
                    if (!props.canExecuteActions || !action) return
                    await props.onExecuteAction(action, payload)
                  }}
                />
                {readOnlyLinks.length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    {readOnlyLinks.map((action) => (
                      <Button key={action.id} size="sm" variant={action.variant ?? 'default'} asChild>
                        <Link href={action.href}>{t(action.labelKey ?? action.id, action.id)}</Link>
                      </Button>
                    ))}
                  </div>
                ) : null}
              </div>
            )
          }
          return null
        })}
      </div>
    </section>
  )
}
