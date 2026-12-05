import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { ShippingCarrierService } from '../lib/shipping-service'
import {
  purchaseLabelForPackingEvent,
  readLabelRequestedEvent,
  selectLabelPurchaseFromRecords,
  type LabelPurchaseSelector,
  type LabelRequestedEvent,
} from '../lib/label-purchase'

export const metadata = {
  event: 'wms.packing.label_requested',
  persistent: true,
  id: 'shipping_carriers:wms-packing-label-requested',
}

type SubscriberContext = {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(payload: unknown, ctx: SubscriberContext): Promise<void> {
  const event = readLabelRequestedEvent(payload)
  if (!event) return
  const printed = commandRegistry.get('wms.packing-tasks.mark-label-printed')
  const failed = commandRegistry.get('wms.packing-tasks.mark-label-failed')
  if (!printed?.execute || !failed?.execute) return
  let em: EntityManager
  let service: ShippingCarrierService
  try {
    em = ctx.resolve<EntityManager>('em')
    service = ctx.resolve<ShippingCarrierService>('shippingCarrierService')
  } catch {
    return
  }
  if (!em || typeof service?.createShipment !== 'function') return
  const forked = typeof em.fork === 'function' ? em.fork() : em
  let selectInput: LabelPurchaseSelector = (current) => selectLabelPurchaseFromRecords(forked, current)
  try {
    const custom = ctx.resolve<LabelPurchaseSelector>('wmsLabelPurchaseSelector')
    if (typeof custom === 'function') selectInput = custom
  } catch {
    selectInput = (current) => selectLabelPurchaseFromRecords(forked, current)
  }
  const runtime = commandRuntime(ctx, event)
  await purchaseLabelForPackingEvent(event, {
    em: forked,
    selectInput,
    createShipment: (input) => service.createShipment(input),
    markPrinted: (current) => mark(printed.execute!, current, runtime),
    markFailed: (current) => mark(failed.execute!, current, runtime),
  })
}

function commandRuntime(ctx: SubscriberContext, event: LabelRequestedEvent): CommandRuntimeContext {
  return {
    container: { resolve: ctx.resolve } as CommandRuntimeContext['container'],
    auth: null,
    organizationScope: null,
    selectedOrganizationId: event.organizationId,
    organizationIds: [event.organizationId],
  }
}

async function mark(
  execute: (input: unknown, ctx: CommandRuntimeContext) => unknown,
  event: LabelRequestedEvent,
  ctx: CommandRuntimeContext,
): Promise<void> {
  await execute(
    {
      id: event.packingTaskId,
      labelRequestId: event.labelRequestId,
      tenantId: event.tenantId,
      organizationId: event.organizationId,
    },
    ctx,
  )
}
