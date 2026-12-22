/**
 * @jest-environment jsdom
 *
 * Issue #12729: the `workflows.definition.steps` guided-tour anchor sits on the studio START card,
 * a small element that always fits in the viewport, instead of the full-height canvas. Read-only
 * viewers render the plain START pill and must not carry the anchor.
 */
import * as React from 'react'
import type { NodeProps } from '@xyflow/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { StartNode } from '../StartNode'
import type { TriggerNodeModel } from '../../../lib/trigger-node'

jest.mock('@xyflow/react', () => ({
  Handle: ({ id }: Record<string, unknown>) => <div data-handle-id={id as string} />,
  Position: { Left: 'left', Right: 'right', Top: 'top', Bottom: 'bottom' },
}))

const STEPS_ANCHOR_SELECTOR = '[data-tour="workflows.definition.steps"]'

const triggerModel: TriggerNodeModel = {
  rows: [],
  hiddenCount: 0,
  triggerCount: 0,
  enabledCount: 0,
  definitionEnabled: true,
}

function renderStartNode(data: Record<string, unknown>) {
  const props = { id: 'start', data, isConnectable: true, selected: false } as unknown as NodeProps
  return renderWithProviders(<StartNode {...props} />)
}

describe('StartNode guided-tour anchor', () => {
  it('marks the studio START card (with the trigger cap) as the steps anchor', () => {
    const { container } = renderStartNode({ label: 'Start', trigger: triggerModel })
    const anchors = container.querySelectorAll(STEPS_ANCHOR_SELECTOR)
    expect(anchors).toHaveLength(1)
    expect(anchors[0].getAttribute('data-node-variant')).toBe('start-card')
  })

  it('does not mark the read-only START pill', () => {
    const { container } = renderStartNode({ label: 'Start' })
    expect(container.querySelector(STEPS_ANCHOR_SELECTOR)).toBeNull()
  })
})
