'use client'

import { useState } from 'react'
import type { Node, Edge, Connection } from '@xyflow/react'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
} from '@open-mercato/ui/primitives/drawer'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Save, MoreVertical, FileText, Trash2, CircleQuestionMark, Play } from 'lucide-react'
import { NODE_TYPE_ICONS, NODE_TYPE_LABELS } from '../../lib/node-type-icons'
import { WorkflowGraph, type WorkflowGraphNodesChangeMeta } from '../WorkflowGraph'
import type { TriggerLike } from '../../lib/trigger-node'
import type { WorkflowMetadataState } from '../../data/types'

export interface MobileVisualEditorProps {
  editable?: boolean
  triggers?: TriggerLike[]
  onOpenTriggers?: () => void
  definitionId: string | null
  isSaving: boolean
  nodes: Node[]
  edges: Edge[]
  onNodesChange: (nodes: Node[], meta: WorkflowGraphNodesChangeMeta) => void
  onEdgesChange: (edges: Edge[]) => void
  onNodeClick: (event: React.MouseEvent, node: Node) => void
  onEdgeClick: (event: React.MouseEvent, edge: Edge) => void
  onConnect: (connection: Connection) => void
  onReconnect?: (oldEdge: Edge, connection: Connection) => void
  onAddNode: (nodeType: string) => void
  onSave: () => void
  onValidate: () => void
  onStartInstance: () => void
  onLoadExample: () => void
  onClear: () => void
  metadata: WorkflowMetadataState
  /**
   * The definition metadata lives in the shared `DefinitionMetadataDrawer`,
   * owned by the page so mobile and desktop cannot drift apart again — the
   * mobile-only sheet never grew the context schema, interpolation mode or
   * error handler the desktop form gained.
   */
  onMetadataOpenChange: (open: boolean) => void
}

const NODE_TYPES = ['start', 'userTask', 'automated', 'invokeAgent', 'waitForSignal', 'waitForTimer', 'waitForCondition', 'subWorkflow', 'ifElse', 'switch', 'parallelFork', 'parallelJoin', 'end'] as const

export function MobileVisualEditor({
  definitionId,
  editable = true,
  triggers,
  onOpenTriggers,
  isSaving,
  nodes,
  edges,
  onNodesChange,
  onEdgesChange,
  onNodeClick,
  onEdgeClick,
  onConnect,
  onReconnect,
  onAddNode,
  onSave,
  onValidate,
  onStartInstance,
  onLoadExample,
  onClear,
  metadata,
  onMetadataOpenChange,
}: MobileVisualEditorProps) {
  const t = useT()
  const [showMoreActions, setShowMoreActions] = useState(false)

  const { workflowName } = metadata

  return (
    <div className="flex flex-col h-full">
      <div className="shrink-0 flex items-center justify-between gap-1 border-b border-border bg-background px-3 py-2">
        <h1 className="truncate text-sm font-semibold">
          {definitionId ? (workflowName || t('workflows.definitions.singular')) : t('workflows.backend.definitions.visual_editor.title')}
        </h1>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="outline"
            size="sm"
            onClick={() => onMetadataOpenChange(true)}
            className="h-8 px-2"
            aria-label={t('workflows.mobile.metadata', 'Metadata')}
          >
            <FileText className="h-4 w-4" />
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={onValidate}
            disabled={isSaving}
            className="h-8 px-2"
            aria-label={t('workflows.mobile.validate')}
          >
            <CircleQuestionMark className="h-4 w-4" />
          </Button>
          <Button
            size="sm"
            onClick={onSave}
            disabled={isSaving || !editable}
            className="h-8 px-2"
            aria-label={isSaving ? t('workflows.mobile.saving') : t('workflows.mobile.save')}
          >
            <Save className="h-4 w-4" />
            <span className="ml-1 text-xs">{isSaving ? '...' : definitionId ? t('workflows.common.update') : t('workflows.common.save')}</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-8 w-8 p-0"
            onClick={() => setShowMoreActions(true)}
            aria-label={t('workflows.mobile.moreActions', 'More')}
          >
            <MoreVertical className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <div className="shrink-0 border-b border-border bg-background px-3 py-2">
        <div className="flex gap-1.5 overflow-x-auto pb-0.5">
          {editable && NODE_TYPES.map((nodeType) => {
            const Icon = NODE_TYPE_ICONS[nodeType]
            return (
              <button
                key={nodeType}
                onClick={() => onAddNode(nodeType)}
                className="flex shrink-0 items-center gap-1 rounded-md border bg-background px-2 py-1.5 text-xs hover:bg-muted active:bg-muted/50"
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{t(`workflows.nodeTypes.${nodeType}`, NODE_TYPE_LABELS[nodeType].title)}</span>
              </button>
            )
          })}
        </div>
      </div>

      <div className="relative min-h-0 flex-1">
        <WorkflowGraph
          initialNodes={nodes}
          initialEdges={edges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onNodeClick={onNodeClick}
          onEdgeClick={onEdgeClick}
          onConnect={onConnect}
          onReconnect={onReconnect}
          editable={editable}
          triggers={triggers}
          onOpenTriggers={editable ? onOpenTriggers : undefined}
          height="100%"
        />

        {editable && nodes.length === 0 && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-4">
            <div className="text-center">
              <h2 className="mb-2 text-lg font-semibold text-foreground">{t('workflows.mobile.startBuilding', 'Start Building')}</h2>
              <p className="mb-3 text-sm text-muted-foreground">{t('workflows.mobile.startBuildingHint', 'Tap a step type above to add it')}</p>
              <button
                onClick={onLoadExample}
                className="pointer-events-auto text-sm text-primary hover:underline"
              >
                {t('workflows.mobile.loadExample', 'Load an example workflow')}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* An action sheet, so it rises from the bottom edge the thumb is at
          rather than centring a modal over the canvas. Escape closes it. */}
      <Drawer open={showMoreActions} onOpenChange={setShowMoreActions}>
        <DrawerContent
          side="bottom"
          data-testid="workflow-mobile-actions-drawer"
          closeAriaLabel={t('workflows.mobile.closeActions', 'Close actions')}
        >
          <DrawerHeader>
            <DrawerTitle>{t('workflows.mobile.moreActions', 'More Actions')}</DrawerTitle>
          </DrawerHeader>
          <DrawerBody className="space-y-2 pb-5">
            <button
              disabled={!editable}
              onClick={() => { onLoadExample(); setShowMoreActions(false) }}
              className="flex w-full items-center gap-3 rounded-lg border p-3 text-left text-sm hover:bg-muted active:bg-muted"
            >
              {t('workflows.mobile.loadExample', 'Load Example')}
            </button>
            {definitionId && (
              <button
                onClick={() => { onStartInstance(); setShowMoreActions(false) }}
                disabled={isSaving}
                className="flex w-full items-center gap-3 rounded-lg border p-3 text-left text-sm hover:bg-muted active:bg-muted disabled:opacity-50"
              >
                <Play className="h-4 w-4" />
                {t('workflows.actions.startInstance')}
              </button>
            )}
            <button
              onClick={() => { onClear(); setShowMoreActions(false) }}
              disabled={isSaving || !editable}
              className="flex w-full items-center gap-3 rounded-lg border p-3 text-left text-sm text-destructive hover:bg-muted active:bg-muted disabled:opacity-50"
            >
              <Trash2 className="h-4 w-4" />
              {t('workflows.mobile.clear', 'Clear')}
            </button>
          </DrawerBody>
        </DrawerContent>
      </Drawer>

    </div>
  )
}
