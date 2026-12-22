/**
 * @jest-environment jsdom
 *
 * A step waiting for an external agent runtime mounts the
 * `workflows.instance.step:deferred-agent` injection spot, so the runtime's
 * owner can show live status without this module importing it.
 */
import * as React from 'react'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { RunStepInspector } from '../run/RunStepInspector'
import { WORKFLOW_DEFERRED_AGENT_INJECTION_SPOT_ID } from '../../lib/deferred-agent-spot'
import extensionPoints from '../../extension-points'

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: ({ spotId, context }: { spotId: string; context: unknown }) => (
    <div data-testid="injection-spot" data-spot-id={spotId} data-context={JSON.stringify(context)} />
  ),
}))

describe('RunStepInspector deferred agent spot', () => {
  it('mounts the spot with the run id, step and instance for a waiting attempt', () => {
    renderWithProviders(
      <RunStepInspector
        stepId="call_customer"
        instanceId="instance-1"
        executions={[
          {
            id: 'si-1',
            stepId: 'call_customer',
            status: 'ACTIVE',
            deferredAgent: { state: 'pending', runId: 'run-1' },
          },
        ]}
      />,
    )
    const spot = screen.getByTestId('injection-spot')
    expect(spot.getAttribute('data-spot-id')).toBe('workflows.instance.step:deferred-agent')
    expect(JSON.parse(spot.getAttribute('data-context') ?? '{}')).toEqual({
      runId: 'run-1',
      state: 'pending',
      stepId: 'call_customer',
      instanceId: 'instance-1',
      placement: 'inspector',
    })
  })

  it('mounts no spot for an attempt that is not waiting', () => {
    renderWithProviders(
      <RunStepInspector
        stepId="call_customer"
        executions={[{ id: 'si-1', stepId: 'call_customer', status: 'COMPLETED' }]}
      />,
    )
    expect(screen.queryByTestId('injection-spot')).toBeNull()
  })

  it('declares the spot as a module extension point', () => {
    expect(extensionPoints.hosts.deferredAgentStatus.spotId).toBe(WORKFLOW_DEFERRED_AGENT_INJECTION_SPOT_ID)
  })
})
