const mockReport = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: (...args: unknown[]) => mockReport(...args) }))

import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { InitSetupContext } from '@open-mercato/shared/modules/setup'
import { features } from '../acl'
import { metadata } from '../index'
import { setup } from '../setup'
import { eventsConfig } from '../events'
import { idleCloseScheduleId, retentionScheduleId } from '../lib/scheduling'

describe('assisted_selling registration (§6.9)', () => {
  it('declares the six §6.9 features', () => {
    expect(features.map((feature) => feature.id).sort()).toEqual([
      'assisted_selling.attributions.view',
      'assisted_selling.messages.post',
      'assisted_selling.proposals.author',
      'assisted_selling.settings.manage',
      'assisted_selling.threads.participate',
      'assisted_selling.threads.view',
    ])
  })

  it('requires cart and is ejectable', () => {
    expect(metadata.requires).toEqual(['cart'])
    expect(metadata.ejectable).toBe(true)
  })

  it('grants admin the module wildcard', () => {
    expect(setup.defaultRoleFeatures?.admin).toEqual(['assisted_selling.*'])
  })

  it('grants employee conversation access and cart.proposals.view, nothing more (D-R5-AS1)', () => {
    expect(setup.defaultRoleFeatures?.employee).toEqual([
      'assisted_selling.threads.view',
      'assisted_selling.threads.participate',
      'assisted_selling.messages.post',
      'cart.proposals.view',
    ])
  })

  it('keeps authoring, attribution and settings away from employee', () => {
    const employee = setup.defaultRoleFeatures?.employee ?? []
    expect(employee).not.toContain('assisted_selling.proposals.author')
    expect(employee).not.toContain('assisted_selling.attributions.view')
    expect(employee).not.toContain('assisted_selling.settings.manage')
  })
})

describe('assisted_selling events (§6.8)', () => {
  const ids = eventsConfig.events.map((event) => event.id)

  it('declares the twelve §6.8 ids and no reopened id', () => {
    expect(ids).toHaveLength(12)
    expect(ids).not.toContain('assisted_selling.proposal.reopened')
  })

  it('does not broadcast the operator-facing attribution.degraded event', () => {
    const degraded = eventsConfig.events.find((event) => event.id === 'assisted_selling.attribution.degraded')
    expect(degraded).toBeDefined()
    expect(degraded?.clientBroadcast).not.toBe(true)
  })
})

describe('assisted_selling schedule registration in setup (§5.10, #8462)', () => {
  const scope = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }

  function setupContext(register: jest.Mock | null): InitSetupContext {
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService' && register !== null,
      resolve: () => ({ ensureModuleSchedule: register }),
    } as unknown as AppContainer
    return { ...scope, em: {} as EntityManager, container } as InitSetupContext
  }

  beforeEach(() => {
    mockReport.mockClear()
    jest.useFakeTimers()
  })
  afterEach(() => jest.useRealTimers())

  it.each(['seedDefaults', 'onOrganizationCreated'] as const)('%s registers both schedules of the organization', async (hook) => {
    const register = jest.fn(async () => undefined)
    await setup[hook]!(setupContext(register))
    expect(register.mock.calls.map(([registration]) => (registration as { id: string }).id)).toEqual([
      idleCloseScheduleId(scope.organizationId),
      retentionScheduleId(scope.organizationId),
    ])
    expect(mockReport).not.toHaveBeenCalled()
  })

  it.each(['seedDefaults', 'onOrganizationCreated'] as const)('%s resolves and reports when register keeps failing', async (hook) => {
    const register = jest.fn(async () => {
      throw new Error('scheduler down')
    })
    const pending = setup[hook]!(setupContext(register))
    await jest.advanceTimersByTimeAsync(2500)
    await expect(pending).resolves.toBeUndefined()
    expect(mockReport).toHaveBeenCalledWith(expect.any(AggregateError), {
      module: 'assisted_selling',
      code: 'assisted_selling.schedule_registration_failed',
    })
  })

  it.each(['seedDefaults', 'onOrganizationCreated'] as const)('%s resolves and reports without the scheduler module', async (hook) => {
    await expect(setup[hook]!(setupContext(null))).resolves.toBeUndefined()
    expect(mockReport).toHaveBeenCalledWith(expect.any(Error), { module: 'assisted_selling', code: 'assisted_selling.scheduler_unavailable' })
  })
})
