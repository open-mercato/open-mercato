import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { z } from 'zod'

export const dashboardReadMetaSchema = z.object({ degraded: z.boolean() })

export function createDashboardReadPresentation() {
  const meta = { degraded: false }
  return {
    meta,
    text(value: string | null | undefined): string | null {
      if (!looksLikeEncryptedPayload(value)) return value ?? null
      meta.degraded = true
      return null
    },
  }
}
