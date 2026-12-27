import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from '@jest/globals'

import workflowsEn from '../en.json'
import workflowsEs from '../es.json'

const CORE_MODULES_DIR = path.resolve(__dirname, '../../..')

function readCoreCatalog(moduleName: string, locale: 'pl' | 'es'): Record<string, string> {
  const fullPath = path.join(CORE_MODULES_DIR, moduleName, 'i18n', `${locale}.json`)
  return JSON.parse(fs.readFileSync(fullPath, 'utf8')) as Record<string, string>
}

describe('i18n Polish and Spanish diacritics (#5497)', () => {
  it('restores canonical Spanish diacritics across workflows/i18n/es.json', () => {
    expect(workflowsEs).toMatchObject({
      'common.yes': 'Sí',
      'demo.subWorkflow.failed': 'El subflujo de trabajo falló',
      'demo.subWorkflow.noMappings': 'No hay mapeos definidos. Los datos se pasarán sin transformación.',
      'demo.subWorkflow.timeoutMs': 'Tiempo límite (milisegundos)',
      'demo.subWorkflow.title': 'Configuración del subflujo de trabajo',
      'demo.subWorkflow.versionPlaceholder': 'Última versión',
      'demo.userTask.description':
        'Este flujo de trabajo está pausado esperando entrada del usuario. Completa la tarea a continuación para continuar.',
      'demo.userTask.title': 'Se requiere acción del usuario',
      'orderApproval.noWorkflowActive':
        'No hay ningún flujo de trabajo de aprobación activo para este pedido.',
      'orderApproval.submitDecision': 'Enviar decisión',
      'workflows.activities.async': 'Asíncrona',
      'workflows.activities.compensation': 'Compensación',
      'workflows.activities.retryPolicy': 'Política de reintentos',
      'workflows.activities.types.EXECUTE_FUNCTION': 'Ejecutar función',
      'workflows.activities.types.SEND_EMAIL': 'Enviar correo electrónico',
      'workflows.common.operationFailed': 'La operación falló',
      'workflows.common.operationSuccess': 'Operación completada correctamente',
      'workflows.create.eventTriggersDescription':
        'Después de crear esta definición de flujo de trabajo, podrás configurar disparadores de eventos para iniciar automáticamente el flujo de trabajo cuando ocurran eventos específicos en el sistema.',
      'workflows.edgeEditor.continueOnActivityFailureHint':
        'Si no está marcado, la transición fallará cuando alguna actividad falle (predeterminado: no marcado)',
      'workflows.edgeEditor.postConditionsHint':
        'Reglas de negocio a validar DESPUÉS de que se active la transición (solo registro)',
      'workflows.edgeEditor.priorityHint':
        'Las transiciones con mayor prioridad se evalúan primero (predeterminado: 100, rango: 0-9999)',
      'workflows.edgeEditor.triggerDescriptions.signal': 'Espera una señal o evento externo',
      'workflows.fieldEditors.preConditions.validationMessagesPlaceholder':
        'en: Your cart is empty. Please add items before checkout.\npl: Twój koszyk jest pusty. Dodaj produkty przed zakupem.\nes: Tu carrito está vacío. Agrega artículos antes de proceder.',
      'workflows.form.fieldTypes.textarea': 'Área de texto',
      'workflows.form.placeholders.formKey': 'formulario_aprobacion',
      'workflows.instances.sections.executionTimeline': 'Cronología de ejecución',
      'workflows.instances.status.RUNNING': 'En ejecución',
      'workflows.nodeTypes.waitForSignal': 'ESPERAR SEÑAL',
      'workflows.signals.plural': 'Señales',
      'workflows.signals.sendByCorrelationKey': 'Enviar a múltiples flujos de trabajo',
      'workflows.steps.types.PARALLEL_FORK': 'Bifurcación paralela',
      'workflows.steps.types.PARALLEL_JOIN': 'Unión paralela',
      'workflows.tasks.detail.overdueWarning': 'Esta tarea está vencida.',
      'workflows.triggers.hints.eventPattern':
        'Usa * como comodín: "sales.orders.*" coincide con cualquier evento de pedido',
      'workflows.validation.invalidWorkflowId':
        'El ID del flujo de trabajo solo puede contener letras minúsculas, números, guiones y guiones bajos',
      'workflows.visualEditor.metadata.readOnlyNotice':
        'Este flujo de trabajo está definido en código y no se puede editar aquí.',
      'workflows.visualEditor.metadata.sections.presentationHint':
        'Cómo se reconoce y se encuentra este flujo de trabajo en las listas.',
    })
  })

  it('keeps workflows/i18n/es.json free of stripped singular -cion/-sion suffixes', () => {
    const enRecord = workflowsEn as Record<string, string>
    const offenders: string[] = []

    for (const [key, value] of Object.entries(workflowsEs as Record<string, string>)) {
      if (enRecord[key] === value) continue
      const cleaned = value
        .replace(/\{\{?[^{}]+\}?\}/g, ' ')
        .replace(/\b[a-z0-9]+_[a-z0-9_]+\b/g, ' ')
      const match = cleaned.match(/\b[a-zA-Z]*(?:cion|sion)\b/gi)
      if (match) {
        offenders.push(`${key}: ${match.join(', ')}`)
      }
    }

    expect(offenders).toEqual([])
  })

  it('restores canonical Polish diacritics in fixed core catalogues', () => {
    const shippingPl = readCoreCatalog('shipping_carriers', 'pl')
    expect(shippingPl).toMatchObject({
      'shipping_carriers.action.createShipment': 'Utwórz przesyłkę',
      'shipping_carriers.column.shippingStatus': 'Status wysyłki',
      'shipping_carriers.column.trackingStatus': 'Status śledzenia',
      'shipping_carriers.feature.manage': 'Zarządzanie operacjami przewoźników',
      'shipping_carriers.feature.view': 'Podgląd przesyłek przewoźników',
      'shipping_carriers.status.delivered': 'Doręczono',
      'shipping_carriers.status.failed_delivery': 'Doręczenie nieudane',
      'shipping_carriers.status.out_for_delivery': 'W doręczeniu',
      'shipping_carriers.status.returned': 'Zwrócono',
    })

    const customersPl = readCoreCatalog('customers', 'pl')
    expect(customersPl).toMatchObject({
      'customers.companies.form.dictionary.addIndustry': 'Dodaj branżę',
      'customers.companies.form.dictionary.dialogTitleIndustry': 'Dodaj branżę',
      'customers.companies.form.dictionary.promptIndustry': 'Wpisz nową nazwę branży',
      'customers.companies.form.industry.placeholder': 'Wybierz branżę',
      'customers.interactions.cursor.invalid': 'Nieprawidłowy kursor.',
      'customers.people.form.department': 'Dział',
      'customers.people.form.groups.social': 'Społeczności i linki',
    })
  })

  it('restores canonical Spanish diacritics in remaining core catalogues', () => {
    const shippingEs = readCoreCatalog('shipping_carriers', 'es')
    expect(shippingEs).toMatchObject({
      'shipping_carriers.action.createShipment': 'Crear envío',
      'shipping_carriers.create.back': 'Atrás',
      'shipping_carriers.create.estimatedDays': '{days} día(s)',
      'shipping_carriers.create.field.addressLine1': 'Dirección (línea 1)',
      'shipping_carriers.create.field.countryCode': 'Código de país (ISO)',
      'shipping_carriers.create.field.email': 'Correo electrónico',
      'shipping_carriers.create.field.phone': 'Teléfono',
      'shipping_carriers.errors.upstreamFailed':
        'Error en la solicitud al transportista. Inténtalo de nuevo más tarde.',
      'shipping_carriers.feature.view': 'Ver envíos de transportistas',
      'shipping_carriers.status.in_transit': 'En tránsito',
    })

    const paymentEs = readCoreCatalog('payment_gateways', 'es')
    expect(paymentEs).toMatchObject({
      'payment_gateways.captureMethod.automatic': 'Automática',
      'payment_gateways.field.captureMethod': 'Método de captura de la pasarela',
      'payment_gateways.transactions.columns.lastPolledAt': 'Última consulta',
      'payment_gateways.transactions.columns.lastWebhookAt': 'Último webhook',
      'payment_gateways.transactions.columns.redirectUrl': 'URL de redirección',
      'payment_gateways.transactions.columns.session': 'ID de sesión',
      'payment_gateways.transactions.columns.transactionId': 'ID de transacción',
      'payment_gateways.transactions.log.code': 'Código',
      'payment_gateways.transactions.log.runId': 'ID de ejecución',
      'payment_gateways.transactions.success.refreshStatus':
        'El estado de la transacción se actualizó',
    })

    const customersEs = readCoreCatalog('customers', 'es')
    expect(customersEs).toMatchObject({
      'customers.errors.interaction_required': 'Se requiere el ID de la interacción',
      'customers.interactions.cursor.invalid': 'Cursor no válido.',
      'customers.personTags.description.labels':
        'Etiquetas rápidas que puedes crear directamente para este registro.',
      'customers.personTags.emptyCategory':
        'Todavía no se han agregado elementos a esta categoría.',
      'customers.personTags.emptyDictionaryCategory':
        'Todavía no hay opciones configuradas para esta categoría.',
      'customers.personTags.emptySearchResults':
        'Ninguna opción coincide con la búsqueda actual.',
    })

    const staffEs = readCoreCatalog('staff', 'es')
    expect(staffEs).toMatchObject({
      'staff.availabilityRuleSets.errors.assigned':
        'El horario está asignado a un recurso o miembro del equipo y no se puede eliminar.',
      'staff.teamMembers.detail.addresses.country.subtitle': 'buscar un país',
    })

    const plannerEs = readCoreCatalog('planner', 'es')
    expect(plannerEs).toMatchObject({
      'planner.availabilityRuleSets.errors.assigned':
        'El horario está asignado a un recurso o miembro del equipo y no se puede eliminar.',
    })

    const resourcesEs = readCoreCatalog('resources', 'es')
    expect(resourcesEs).toMatchObject({
      'resources.availabilityRuleSets.errors.assigned':
        'El horario está asignado a un recurso o miembro del equipo y no se puede eliminar.',
    })

    const designSystemEs = readCoreCatalog('design_system', 'es')
    expect(designSystemEs).toMatchObject({
      'design_system.gallery.blockExamples.In transit': 'En tránsito',
    })
  })
})
