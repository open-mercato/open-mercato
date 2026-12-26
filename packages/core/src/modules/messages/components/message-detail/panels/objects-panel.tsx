"use client"

import type { MessageObjectAction } from '@open-mercato/shared/modules/messages/types'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import {
  getMessageUiComponentRegistry,
} from '../../utils/typeUiRegistry'
import { getMessageObjectType } from '../../../lib/message-objects-registry'
import type { MessageAction, MessageDetail } from '../types'
import { toObjectAction } from '../utils'

type ObjectsPanelProps = {
  detail: MessageDetail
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
<<<<<<< HEAD
            const storedActions: MessageObjectAction[] = objectActions
              ? Array.from(objectActions.entries()).map(([actionId, action]) => toObjectAction(actionId, action))
              : []
            const typeDefinitionActions: MessageObjectAction[] = storedActions.length === 0
              ? (objectType?.actions ?? [])
              : []
            const actions = storedActions.length > 0 ? storedActions : typeDefinitionActions
=======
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
>>>>>>> 36555db4a7 (fix(messages): restrict action commands to message types and visible objects (#13916) (#14217))

            return (
              <DetailComponent
                key={item.id}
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
                actions={actions}
                icon={objectType?.icon}
                onAction={async (actionId, payload) => {
                  const action = objectActions?.get(actionId)
                  if (!action) return
                  await props.onExecuteAction(action, payload)
                }}
              />
            )
          }
          return null
        })}
      </div>
    </section>
  )
}
