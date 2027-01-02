import type { CalendarEventTypeRegistry } from './lib/calendarEventTypeContract'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import calendarVisitWidget from './widgets/injection/calendar-visit/widget'
import { asFunction, asValue } from 'awilix'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { defineProcessDiRegistrar, registerCallerSetup, registerProcessActivation } from '@open-mercato/shared/lib/di/process-registrar'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  registerGatewayAdapter,
  registerPaymentGatewayDescriptor,
  registerWebhookHandler,
} from '@open-mercato/shared/modules/payment_gateways/types'
import { createExampleTodoSummaryService } from './lib/todoSummaryService'
import { registerShippingAdapter } from '@open-mercato/core/modules/shipping_carriers/lib/adapter-registry'
import { registerWebhookEndpointAdapter } from '@open-mercato/webhooks/modules/webhooks/lib/adapter-registry'
import { mockGatewayAdapter } from './lib/mock-gateway-adapter'
import { mockWebhookEndpointAdapter } from './lib/mock-webhook-endpoint-adapter'
import { mockShippingAdapter } from './lib/mock-shipping-adapter'
import { exampleCurrencyRateProvider } from './lib/mock-currency-rate-provider'
import { registerCurrencyRateProvider } from '@open-mercato/core/modules/currencies/services/providers/registry'
import { createVisitBookingSerializingCommandBus } from './lib/visitBookingSerialization'
import { syncQaCapacityProbeRegistration } from './lib/qaCapacityProbe'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createExampleExternalErp, EXAMPLE_TODO_ERP } from './lib/exampleExternalErp'
import { createExamplePrivacyHandler } from './lib/privacy'

const defaultExampleExternalErp = createExampleExternalErp()

function readMockWebhookSessionId(payload: Record<string, unknown> | null): string | null {
  const data = payload?.data
  if (!data || typeof data !== 'object') return null
  const sessionId = (data as Record<string, unknown>).id
  return typeof sessionId === 'string' && sessionId.trim().length > 0 ? sessionId.trim() : null
}

/** DI token this module owns. Exported so callers and tests name it once. */
export const EXAMPLE_TODO_SUMMARY_SERVICE = 'exampleTodoSummaryService' as const
export const EXAMPLE_CURRENCY_RATE_PROVIDER = 'exampleCurrencyRateProvider' as const

// Example DI registrar; modules can register their own services/components
function registerCalendar(container: AppContainer): void {
  let calendarRegistry: CalendarEventTypeRegistry | null
  try {
    calendarRegistry = container.resolve<CalendarEventTypeRegistry>('calendarEventTypeRegistry')
  } catch {
    calendarRegistry = null
  }
  if (calendarRegistry) {
    for (const definition of calendarVisitWidget.eventTypes) calendarRegistry.upsert('example', definition)
    for (const [key, definition] of Object.entries(calendarVisitWidget.eventTypeOverrides ?? {})) calendarRegistry.replace('example', key, definition)
    for (const patch of calendarVisitWidget.eventTypePatches ?? []) calendarRegistry.patch('example', patch)
  }


}

function registerServices(container: AppContainer) {
  // The module's own service registration, as opposed to the adapter-registry calls
  // below (which register into module-external registries, not into this container).
  //
  // `.scoped()` is the lifetime that matters here: the service closes over the request
  // container's `em`, so a singleton would pin one request's EntityManager — and with it
  // one request's tenant — for the life of the process.
  container.register({
    [EXAMPLE_TODO_SUMMARY_SERVICE]: asFunction(createExampleTodoSummaryService).scoped(),
    [EXAMPLE_CURRENCY_RATE_PROVIDER]: asValue(exampleCurrencyRateProvider),
    [EXAMPLE_TODO_ERP]: asValue(defaultExampleExternalErp),
    examplePrivacyHandler: asFunction(({ em }: { em: EntityManager }) =>
      createExamplePrivacyHandler(em),
    ).scoped().proxy(),
  })

}

/**
 * The mock gateways settle payments without moving money, so a production deployment gets them only
 * when it asks for them, for example for a demo.
 */
export function areExamplePaymentProvidersEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanWithDefault(
    env.OM_ENABLE_EXAMPLE_PAYMENT_PROVIDERS,
    env.NODE_ENV !== 'production' || parseBooleanWithDefault(env.OM_INTEGRATION_TEST, false),
  )
}

function registerPaymentProviders(): void {
  // Register mock gateway adapter for payment testing (no real credentials needed)
  registerGatewayAdapter(mockGatewayAdapter)
  registerGatewayAdapter({
    ...mockGatewayAdapter,
    providerKey: 'mock_usd',
  })
  registerGatewayAdapter({
    ...mockGatewayAdapter,
    providerKey: 'mock_processing',
    async createSession(input) {
      const result = await mockGatewayAdapter.createSession({
        ...input,
        captureMethod: 'manual',
      })
      return {
        ...result,
        status: 'pending',
      }
    },
  })
  registerGatewayAdapter({
    ...mockGatewayAdapter,
    providerKey: 'mock_payer_required',
  })
  registerWebhookHandler('mock', mockGatewayAdapter.verifyWebhook, {
    readSessionIdHint: readMockWebhookSessionId,
  })
  registerWebhookHandler('mock_usd', mockGatewayAdapter.verifyWebhook, {
    readSessionIdHint: readMockWebhookSessionId,
  })
  registerWebhookHandler('mock_processing', mockGatewayAdapter.verifyWebhook, {
    readSessionIdHint: readMockWebhookSessionId,
  })
  registerWebhookHandler('mock_payer_required', mockGatewayAdapter.verifyWebhook, {
    readSessionIdHint: readMockWebhookSessionId,
  })
  registerPaymentGatewayDescriptor({
    providerKey: 'mock',
    label: 'Mock Gateway',
    sessionConfig: {
      fields: [
        {
          key: 'captureMethod',
          label: 'Capture method',
          type: 'select',
          options: [
            { value: 'automatic', label: 'Automatic capture' },
            { value: 'manual', label: 'Manual capture' },
          ],
        },
      ],
      supportedCurrencies: '*',
      supportedPaymentTypes: [{ value: 'mock', label: 'Mock payment' }],
      presentation: 'either',
    },
  })
  registerPaymentGatewayDescriptor({
    providerKey: 'mock_usd',
    label: 'Mock Gateway (USD only)',
    sessionConfig: {
      fields: [
        {
          key: 'captureMethod',
          label: 'Capture method',
          type: 'select',
          options: [
            { value: 'automatic', label: 'Automatic capture' },
            { value: 'manual', label: 'Manual capture' },
          ],
        },
      ],
      supportedCurrencies: ['USD'],
      supportedPaymentTypes: [{ value: 'mock', label: 'Mock payment' }],
      presentation: 'either',
    },
  })
  registerPaymentGatewayDescriptor({
    providerKey: 'mock_processing',
    label: 'Mock Gateway (pending state)',
    sessionConfig: {
      fields: [
        {
          key: 'captureMethod',
          label: 'Capture method',
          type: 'select',
          options: [
            { value: 'automatic', label: 'Automatic capture' },
            { value: 'manual', label: 'Manual capture' },
          ],
        },
      ],
      supportedCurrencies: '*',
      supportedPaymentTypes: [{ value: 'mock', label: 'Mock payment' }],
      presentation: 'either',
    },
  })
  registerPaymentGatewayDescriptor({
    providerKey: 'mock_payer_required',
    label: 'Mock Gateway (payer email and name required)',
    requiresPayerFields: ['email', 'name'],
    sessionConfig: {
      supportedCurrencies: '*',
      supportedPaymentTypes: [{ value: 'mock', label: 'Mock payment' }],
      presentation: 'either',
    },
  })

}

function registerProviders(): void {
  if (areExamplePaymentProvidersEnabled()) registerPaymentProviders()

  // Register mock shipping adapter for carrier testing (no real credentials needed)
  registerShippingAdapter(mockShippingAdapter)
  registerCurrencyRateProvider(exampleCurrencyRateProvider)

  // Register mock inbound webhook adapter for webhooks module integration tests
  registerWebhookEndpointAdapter(mockWebhookEndpointAdapter)

}


function decorateCommandBus(container: AppContainer): void {
  if (container.hasRegistration('commandBus')) {
    const commandBus = container.resolve<CommandBus>('commandBus')
    container.register({
      commandBus: asValue(createVisitBookingSerializingCommandBus({ commandBus })),
    })
  }

}

function registerLegacy(container: AppContainer): void {
  registerCalendar(container)
  decorateCommandBus(container)
  registerServices(container)
  registerProviders()
  syncQaCapacityProbeRegistration()
}

export const register = defineProcessDiRegistrar((container: AppContainer) => {
  registerServices(container)
  registerProcessActivation(container, () => {
    registerCalendar(container)
    registerProviders()
  })
  registerCallerSetup(container, (scope) => {
    decorateCommandBus(scope)
    syncQaCapacityProbeRegistration()
  })
}, { legacy: registerLegacy })
