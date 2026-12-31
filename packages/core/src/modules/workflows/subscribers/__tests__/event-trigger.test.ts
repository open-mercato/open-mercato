jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

jest.mock('../../lib/event-trigger-service', () => ({
  processEventTriggers: jest.fn().mockResolvedValue({
    triggered: 0,
    skipped: 0,
    errors: [],
    instances: [],
  }),
}))

import { createLogger } from '@open-mercato/shared/lib/logger'
import { createModuleEvents } from '@open-mercato/shared/modules/events'
import '@open-mercato/core/modules/notifications/events'
import { NOTIFICATION_EVENTS, NOTIFICATION_SSE_EVENTS } from '@open-mercato/core/modules/notifications/lib/events'
import { PREFERENCE_UPDATED_EVENT } from '@open-mercato/core/modules/notifications/events'
import handle from '../event-trigger'
import { processEventTriggers } from '../../lib/event-trigger-service'

const processEventTriggersMock = jest.mocked(processEventTriggers)
const subscriberLogger = createLogger('workflows')
const warnMock = subscriberLogger.warn as jest.Mock
const debugMock = subscriberLogger.debug as jest.Mock

describe('workflow event-trigger subscriber', () => {
  beforeEach(() => {
    processEventTriggersMock.mockClear()
    warnMock.mockClear()
    debugMock.mockClear()
  })

  it('warns and skips when subscriber context is missing eventName', async () => {
    await handle(
      { id: 'order-1' },
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resolve: jest.fn(),
      }
    )

    expect(warnMock).toHaveBeenCalledWith(
      'Skipping trigger evaluation because subscriber context is missing eventName'
    )
    expect(processEventTriggersMock).not.toHaveBeenCalled()
  })

  it('checks the current exact declaration before resolving workflow dependencies', async () => {
    const excludedEvent = 'workflow_test.item.previewed'
    const eligibleEvent = 'workflow_test.item.previewed_again'
    createModuleEvents({
      moduleId: 'workflow_test',
      events: [
        { id: excludedEvent, label: 'Item previewed', excludeFromTriggers: true },
        { id: eligibleEvent, label: 'Item previewed again', excludeFromTriggers: false },
      ],
    })
    const resolve = jest.fn(() => ({}))
    const context = { tenantId: 'tenant-1', organizationId: 'org-1', resolve }

    await handle({}, { ...context, eventName: excludedEvent })

    expect(resolve).not.toHaveBeenCalled()
    expect(processEventTriggersMock).not.toHaveBeenCalled()

    await handle({}, { ...context, eventName: eligibleEvent })

    expect(processEventTriggersMock).toHaveBeenCalledTimes(1)
    expect(processEventTriggersMock).toHaveBeenLastCalledWith(
      {},
      expect.anything(),
      expect.objectContaining({ eventName: eligibleEvent })
    )

    createModuleEvents({
      moduleId: 'workflow_test',
      events: [{ id: eligibleEvent, label: 'Item previewed again', excludeFromTriggers: true }],
    })

    await handle({}, { ...context, eventName: eligibleEvent })

    expect(processEventTriggersMock).toHaveBeenCalledTimes(1)
  })

  it.each(['query_index', 'search', 'workflows', 'cache', 'queue'])(
    'keeps excluding events with the %s prefix',
    async (prefix) => {
      const resolve = jest.fn()

      await handle({}, {
        eventName: `${prefix}.item.updated`,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resolve,
      })

      expect(resolve).not.toHaveBeenCalled()
      expect(processEventTriggersMock).not.toHaveBeenCalled()
    }
  )

  it('continues evaluating undeclared custom events with trusted scope', async () => {
    const eventName = 'workflow_test_extension.item.updated'
    const entityManager = {}

    await handle({}, {
      eventName,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resolve: jest.fn(() => entityManager),
    })

    expect(processEventTriggersMock).toHaveBeenCalledWith(
      entityManager,
      expect.anything(),
      { eventName, payload: {}, tenantId: 'tenant-1', organizationId: 'org-1' }
    )
  })

  it('uses trusted scope from subscriber context instead of payload scope', async () => {
    await handle(
      {
        tenantId: 'attacker-tenant',
        organizationId: 'attacker-org',
        orderId: 'order-1',
      },
      {
        eventName: 'sales.order.created',
        tenantId: 'victim-tenant',
        organizationId: 'victim-org',
        resolve: jest.fn((name: string) => {
          if (name === 'em') return {}
          throw new Error(`Unexpected dependency: ${name}`)
        }),
      }
    )

    expect(processEventTriggersMock).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        resolve: expect.any(Function),
      }),
      expect.objectContaining({
        eventName: 'sales.order.created',
        tenantId: 'victim-tenant',
        organizationId: 'victim-org',
        payload: expect.objectContaining({
          tenantId: 'attacker-tenant',
          organizationId: 'attacker-org',
        }),
      })
    )
  })

  it('skips events without trusted scope even if payload contains tenant data', async () => {
    await handle(
      {
        tenantId: 'payload-tenant',
        organizationId: 'payload-org',
      },
      {
        eventName: 'sales.order.created',
        resolve: jest.fn(),
      }
    )

    expect(processEventTriggersMock).not.toHaveBeenCalled()
  })

  it('emits trigger evaluation diagnostics at debug level', async () => {
    await handle(
      { orderId: 'order-1' },
      {
        eventName: 'sales.order.created',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resolve: jest.fn((name: string) => {
          if (name === 'em') return {}
          throw new Error(`Unexpected dependency: ${name}`)
        }),
      }
    )

    expect(debugMock).toHaveBeenCalledWith('Evaluated triggers', {
      event: 'sales.order.created',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      matched: 0,
      triggered: 0,
      skipped: 0,
      errors: 0,
    })
  })

  it('forwards ctx.container when supplied by the event bus', async () => {
    const entityManager = {}
    const resolve = jest.fn((name: string) => {
      if (name === 'em') return entityManager
      throw new Error(`Unexpected dependency: ${name}`)
    })
    const container = {
      resolve,
      hasRegistration: jest.fn(() => false),
    }

    await handle(
      { orderId: 'order-1' },
      {
        eventName: 'sales.order.created',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resolve,
        container: container as never,
      }
    )

    expect(processEventTriggersMock).toHaveBeenCalledWith(
      entityManager,
      container,
      expect.objectContaining({
        eventName: 'sales.order.created',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
    )
  })

  it.each([
    NOTIFICATION_EVENTS.CREATED,
    NOTIFICATION_SSE_EVENTS.CREATED,
    NOTIFICATION_SSE_EVENTS.BATCH_CREATED,
  ])('skips notification system event %s without resolving workflow dependencies', async (eventName) => {
    const resolve = jest.fn(() => ({}))

    await handle(
      { tenantId: 'tenant-1', organizationId: 'org-1' },
      {
        eventName,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resolve,
      }
    )

    expect(resolve).not.toHaveBeenCalled()
    expect(processEventTriggersMock).not.toHaveBeenCalled()
  })

  it('continues evaluating notifications.preference.updated for workflow triggers', async () => {
    const entityManager = {}

    await handle(
      { userId: 'user-1' },
      {
        eventName: PREFERENCE_UPDATED_EVENT,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resolve: jest.fn(() => entityManager),
      }
    )

    expect(processEventTriggersMock).toHaveBeenCalledWith(
      entityManager,
      expect.anything(),
      expect.objectContaining({
        eventName: PREFERENCE_UPDATED_EVENT,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
    )
  })
})
