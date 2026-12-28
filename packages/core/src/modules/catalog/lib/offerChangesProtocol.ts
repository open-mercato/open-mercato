import { z } from 'zod'

export const offerChangesHeader = 'x-om-ext-catalog-offer-changes-protocol'
export const offerChangesProtocol = 'catalog.product.offer-changes/v1'
export const offerProtocolMismatch = { error: 'extension_policy_mismatch', code: 'extension_policy_mismatch' } as const

export const offerChangesSnapshotSchema = z.object({
  id: z.string().uuid(),
  channelId: z.string().uuid(),
  title: z.string(),
  description: z.string().nullable(),
  defaultMediaId: z.string().uuid().nullable(),
  defaultMediaUrl: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()).nullable(),
  isActive: z.boolean(),
  updatedAt: z.string().datetime({ offset: true }),
})

export const offerChangesResultSchema = z.object({
  updatedAt: z.string().datetime({ offset: true }),
  offers: z.array(offerChangesSnapshotSchema),
  offerChangesProtocol: z.literal(offerChangesProtocol),
})

export type OfferChangesSnapshot = z.infer<typeof offerChangesSnapshotSchema>
