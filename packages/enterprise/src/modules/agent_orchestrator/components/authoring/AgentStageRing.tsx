"use client"

import * as React from 'react'
import {
  Cpu,
  FileCode2,
  FileText,
  LayoutGrid,
  Paperclip,
  Play,
  Shield,
  ShieldCheck,
  Sparkles,
  Square,
  Wrench,
} from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { AgentOrbCanvas } from './AgentOrbCanvas'
import { InlineDraftTestResult, type InlineDraftTestState } from './InlineDraftTestResult'
import type { OrbPalette } from './orbPalettes'
import type { AgentFactView } from '../types'

export type AuthoringSlotId =
  | 'identity'
  | 'instructions'
  | 'tools'
  | 'skills'
  | 'attachments'
  | 'model'
  | 'output'
  | 'facts'
  | 'access'
  | 'sample'

export interface AuthoringSlotMeta {
  id: AuthoringSlotId
  name: string
  value: string
  sub: string
  configured: boolean
  muted?: boolean
  warning?: boolean
  error?: boolean
}

const SLOT_ICONS: Record<AuthoringSlotId, React.ComponentType<{ className?: string }>> = {
  identity: Shield,
  instructions: FileText,
  tools: Wrench,
  skills: Sparkles,
  attachments: Paperclip,
  model: Cpu,
  output: FileCode2,
  facts: LayoutGrid,
  access: ShieldCheck,
  sample: Play,
}

type ConnectorGeometry = {
  id: AuthoringSlotId
  arcPath: string
  linePoints: string | null
  selected: boolean
  configured: boolean
}

const ARC_OFFSETS_DEG = [-56, -28, 0, 28, 56] as const
const HALF_ARC_DEG = 10.5

export type AgentStageRingProps = {
  leftSlots: AuthoringSlotMeta[]
  rightSlots: AuthoringSlotMeta[]
  selectedSlot: AuthoringSlotId
  onSelectSlot: (slotId: AuthoringSlotId) => void
  palette: OrbPalette
  temperature: number
  maxSteps: number
  onTemperatureChange: (value: number) => void
  onMaxStepsChange: (value: number) => void
  manualToolCount: number
  inheritedToolCount: number
  moodTitle: string
  moodSub: string
  needsSaveBeforeTest: boolean
  canTest: boolean
  busy: boolean
  testState: InlineDraftTestState
  onSaveAndTest: () => void
  onCancelTest: () => void
  onDismissTestResult: () => void
  agentId: string
  facts: AgentFactView[]
  disabled: boolean
  stageRef?: React.RefObject<HTMLDivElement | null>
}

export function AgentStageRing({
  leftSlots,
  rightSlots,
  selectedSlot,
  onSelectSlot,
  palette,
  temperature,
  maxSteps,
  onTemperatureChange,
  onMaxStepsChange,
  manualToolCount,
  inheritedToolCount,
  moodTitle,
  moodSub,
  needsSaveBeforeTest,
  canTest,
  busy,
  testState,
  onSaveAndTest,
  onCancelTest,
  onDismissTestResult,
  agentId,
  facts,
  disabled,
  stageRef,
}: AgentStageRingProps) {
  const t = useT()
  const gridRef = React.useRef<HTMLDivElement | null>(null)
  const orbCellRef = React.useRef<HTMLDivElement | null>(null)
  const slotRefs = React.useRef<Partial<Record<AuthoringSlotId, HTMLButtonElement | null>>>({})

  const [svgSize, setSvgSize] = React.useState<{ width: number; height: number }>({ width: 0, height: 0 })
  const [shadowEllipse, setShadowEllipse] = React.useState<{ cx: number; cy: number; rx: number; ry: number } | null>(null)
  const [connectors, setConnectors] = React.useState<ConnectorGeometry[]>([])

  const recomputeGeometry = React.useCallback(() => {
    const grid = gridRef.current
    const orbCell = orbCellRef.current
    if (!grid || !orbCell) return
    const gr = grid.getBoundingClientRect()
    const orbTarget = orbCell.querySelector('[data-testid="agent-orb-wrap"]') ?? orbCell
    const or = orbTarget.getBoundingClientRect()
    if (gr.width < 10 || or.width < 10) return

    const cx = or.left - gr.left + or.width / 2
    const cy = or.top - gr.top + or.height / 2
    const radius = or.width * 0.49

    setSvgSize({ width: gr.width, height: gr.height })
    setShadowEllipse({
      cx,
      cy: cy + or.height * 0.42,
      rx: or.width * 0.22,
      ry: or.width * 0.024,
    })

    const next: ConnectorGeometry[] = []
    const buildSide = (items: AuthoringSlotMeta[], side: 'L' | 'R') => {
      items.forEach((slot, index) => {
        const offset = ARC_OFFSETS_DEG[index] ?? 0
        const midDeg = side === 'R' ? offset : 180 - offset
        const midRad = (midDeg * Math.PI) / 180
        const a1 = ((midDeg - HALF_ARC_DEG) * Math.PI) / 180
        const a2 = ((midDeg + HALF_ARC_DEG) * Math.PI) / 180

        const x1 = cx + radius * Math.cos(a1)
        const y1 = cy + radius * Math.sin(a1)
        const x2 = cx + radius * Math.cos(a2)
        const y2 = cy + radius * Math.sin(a2)
        const mx = cx + radius * Math.cos(midRad)
        const my = cy + radius * Math.sin(midRad)
        const ux = Math.cos(midRad)
        const uy = Math.sin(midRad)

        const arcPath = `M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${radius.toFixed(1)} ${radius.toFixed(1)} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}`

        let linePoints: string | null = null
        const tile = slotRefs.current[slot.id]
        if (tile) {
          const tr = tile.getBoundingClientRect()
          const sx = side === 'L' ? tr.right - gr.left : tr.left - gr.left
          const sy = tr.top - gr.top + tr.height / 2

          if (Math.abs(uy) < 0.05) {
            linePoints = `${sx.toFixed(1)},${sy.toFixed(1)} ${mx.toFixed(1)},${my.toFixed(1)}`
          } else {
            const dist = (sy - my) / uy
            const ex = mx + dist * ux
            const cleanStub = side === 'L' ? dist > 14 && ex > sx + 10 : dist > 14 && ex < sx - 10
            if (cleanStub) {
              linePoints = `${sx.toFixed(1)},${sy.toFixed(1)} ${ex.toFixed(1)},${sy.toFixed(1)} ${mx.toFixed(1)},${my.toFixed(1)}`
            } else {
              const leg = 24
              const px = mx + leg * ux
              const py = my + leg * uy
              linePoints = `${sx.toFixed(1)},${sy.toFixed(1)} ${px.toFixed(1)},${py.toFixed(1)} ${mx.toFixed(1)},${my.toFixed(1)}`
            }
          }
        }

        next.push({
          id: slot.id,
          arcPath,
          linePoints,
          selected: selectedSlot === slot.id,
          configured: slot.configured,
        })
      })
    }

    buildSide(leftSlots, 'L')
    buildSide(rightSlots, 'R')
    next.sort((a, b) => Number(a.selected) - Number(b.selected))
    setConnectors(next)
  }, [leftSlots, rightSlots, selectedSlot])

  React.useLayoutEffect(() => {
    const raf = window.requestAnimationFrame(recomputeGeometry)
    return () => window.cancelAnimationFrame(raf)
  }, [recomputeGeometry])

  React.useEffect(() => {
    const grid = gridRef.current
    if (!grid) return
    const handleResize = () => window.requestAnimationFrame(recomputeGeometry)
    window.addEventListener('resize', handleResize)
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(handleResize)
      observer.observe(grid)
    }
    return () => {
      window.removeEventListener('resize', handleResize)
      observer?.disconnect()
    }
  }, [recomputeGeometry])

  const isTesting = testState.phase === 'saving' || testState.phase === 'running'

  const renderSlot = (slot: AuthoringSlotMeta) => {
    const Icon = SLOT_ICONS[slot.id]
    const isSelected = selectedSlot === slot.id
    return (
      <Button
        variant="ghost"
        key={slot.id}
        ref={(el) => {
          slotRefs.current[slot.id] = el
        }}
        type="button"
        onClick={() => onSelectSlot(slot.id)}
        aria-pressed={isSelected}
        data-testid={`agent-slot-${slot.id}`}
        className={cn(
          'relative flex h-auto min-h-20 justify-start whitespace-normal w-full items-start gap-2.5 rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:shadow-focus',
          isSelected
            ? 'border-accent-indigo bg-accent-indigo/5 ring-1 ring-accent-indigo'
            : 'border-border bg-card hover:border-accent-indigo/50',
          !slot.configured && !isSelected && 'border-dashed',
          slot.muted && !isSelected && 'opacity-60',
        )}
      >
        {slot.error ? (
          <span
            aria-hidden="true"
            data-testid={`agent-slot-error-${slot.id}`}
            className="pointer-events-none absolute right-2.5 top-2.5 size-2 rounded-full bg-status-error-icon ring-2 ring-card"
          />
        ) : null}
        <span
          className={cn(
            'flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors',
            isSelected
              ? 'bg-accent-indigo text-accent-indigo-foreground'
              : 'bg-muted text-muted-foreground',
          )}
        >
          <Icon className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold leading-tight text-foreground">{slot.name}</span>
          <span className="mt-0.5 block truncate text-xs text-foreground">{slot.value}</span>
          <span
            className={cn(
              'block truncate text-xs',
              slot.error
                ? 'font-medium text-status-error-text'
                : slot.warning
                  ? 'text-status-warning-text'
                  : 'text-muted-foreground',
            )}
          >
            {slot.sub}
          </span>
        </span>
      </Button>
    )
  }

  return (
    <section
      ref={stageRef}
      aria-label={t('agent_orchestrator.authoring.stage.ariaLabel', 'Agent overview')}
      className="flex scroll-mt-3 flex-col gap-5 rounded-xl border border-border bg-card p-5"
    >
      <div
        ref={gridRef}
        className="relative grid grid-cols-2 items-start gap-3 md:grid-cols-[minmax(0,1fr)_minmax(260px,1.75fr)_minmax(0,1fr)] md:items-center md:gap-7"
      >
        {svgSize.width > 0 && svgSize.height > 0 ? (
          <svg
            aria-hidden="true"
            viewBox={`0 0 ${svgSize.width} ${svgSize.height}`}
            className="pointer-events-none absolute inset-0 z-0 hidden h-full w-full overflow-visible md:block"
          >
            {shadowEllipse ? (
              <ellipse
                cx={shadowEllipse.cx}
                cy={shadowEllipse.cy}
                rx={shadowEllipse.rx}
                ry={shadowEllipse.ry}
                className="fill-accent-indigo opacity-15"
              />
            ) : null}
            {connectors.map((c) => {
              const strokeClass = c.selected
                ? 'stroke-accent-indigo'
                : c.configured
                  ? 'stroke-accent-indigo/40'
                  : 'stroke-border'
              return (
                <g key={c.id} fill="none" strokeLinecap="round" strokeLinejoin="round">
                  {c.linePoints ? (
                    <polyline
                      points={c.linePoints}
                      className={strokeClass}
                      strokeWidth={c.selected ? 2 : 1.35}
                      opacity={c.selected ? 1 : 0.85}
                    />
                  ) : null}
                  <path d={c.arcPath} className={strokeClass} strokeWidth={c.selected ? 4.5 : 2.5} />
                </g>
              )
            })}
          </svg>
        ) : null}

        <div className="relative z-10 order-2 flex flex-col gap-2.5 md:order-1">
          {leftSlots.map(renderSlot)}
        </div>

        <div
          ref={orbCellRef}
          className="relative z-10 order-1 col-span-2 flex items-center justify-center py-2 md:order-2 md:col-span-1"
        >
          <AgentOrbCanvas
            palette={palette}
            temperature={temperature}
            maxSteps={maxSteps}
            manualToolCount={manualToolCount}
            inheritedToolCount={inheritedToolCount}
            busy={isTesting || busy}
            ariaLabel={t(
              'agent_orchestrator.authoring.orb.ariaLabel',
              'Living orb representing the agent. It reacts to the model, temperature, max steps, tools, and skills.',
            )}
          />
        </div>

        <div className="relative z-10 order-3 flex flex-col gap-2.5">
          {rightSlots.map(renderSlot)}
        </div>
      </div>

      <div className="relative z-10 flex flex-col items-center gap-3 pt-1">
        <div className="text-center" aria-live="polite">
          <p className="text-sm font-semibold text-foreground">{moodTitle}</p>
          <p className="text-xs text-muted-foreground">{moodSub}</p>
        </div>

        <div className="grid w-full max-w-sm grid-cols-2 gap-4">
          <label className="space-y-1 text-xs font-medium text-foreground">
            <span className="flex items-center justify-between">
              <span>{t('agent_orchestrator.authoring.stage.temperature', 'Temperature')}</span>
              <span className="font-mono text-muted-foreground">{temperature.toFixed(2)}</span>
            </span>
            <input
              type="range"
              min={0}
              max={2}
              step={0.05}
              value={temperature}
              disabled={disabled}
              onChange={(e) => onTemperatureChange(Number(e.target.value))}
              className="h-5 w-full accent-accent-indigo"
              aria-label={t('agent_orchestrator.authoring.fields.temperature', 'Temperature (0–2)')}
            />
          </label>
          <label className="space-y-1 text-xs font-medium text-foreground">
            <span className="flex items-center justify-between">
              <span>{t('agent_orchestrator.authoring.stage.maxSteps', 'maxSteps')}</span>
              <span className="font-mono text-muted-foreground">{maxSteps}</span>
            </span>
            <input
              type="range"
              min={1}
              max={25}
              step={1}
              value={maxSteps}
              disabled={disabled}
              onChange={(e) => onMaxStepsChange(Math.round(Number(e.target.value)))}
              className="h-5 w-full accent-accent-indigo"
              aria-label={t('agent_orchestrator.authoring.fields.maxSteps', 'Max steps (1–25)')}
            />
          </label>
        </div>

        <div className="flex items-center gap-2">
          {isTesting ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onCancelTest}
              data-testid="cancel-draft-test-button"
            >
              <Spinner size="sm" className="mr-1.5" />
              <Square className="mr-1 size-3" />
              {testState.phase === 'saving'
                ? t('agent_orchestrator.authoring.test.saving', 'Saving draft…')
                : t('agent_orchestrator.authoring.test.cancel', 'Cancel test')}
            </Button>
          ) : (
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={disabled || !canTest}
              onClick={onSaveAndTest}
              data-testid="save-and-test-button"
            >
              <Play className="mr-1.5 size-3.5" />
              {needsSaveBeforeTest
                ? t('agent_orchestrator.authoring.actions.saveAndTest', 'Save & Test')
                : t('agent_orchestrator.authoring.actions.testDraftShort', 'Test draft')}
            </Button>
          )}
        </div>
      </div>

      <InlineDraftTestResult
        state={testState}
        agentId={agentId}
        facts={facts}
        onDismiss={onDismissTestResult}
      />
    </section>
  )
}
