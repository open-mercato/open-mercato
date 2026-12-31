"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { buildInventoryMutationReferenceId } from '../../lib/inventoryMutationUi'

export function useInventoryMutationReference(open: boolean) {
  const t = useT()
  const pending = React.useRef<{ id: string; signature: string; state: 'submitted' | 'rejected' | 'retried' } | null>(null)

  React.useEffect(() => {
    if (!open) pending.current = null
  }, [open])

  const referenceFor = React.useCallback((payload: Record<string, unknown>) => {
    const signature = JSON.stringify(payload)
    if (pending.current?.signature === signature) {
      pending.current.state = pending.current.state === 'rejected' ? 'submitted' : 'retried'
      return pending.current.id
    }
    if (pending.current && pending.current.state !== 'rejected') {
      throw new Error(t(
        'wms.backend.inventory.mutations.errors.unconfirmed',
        'The previous submission may have succeeded. Retry it unchanged or check inventory before starting a new operation.',
      ))
    }
    pending.current = { id: buildInventoryMutationReferenceId(), signature, state: 'submitted' }
    return pending.current.id
  }, [t])

  const clearRejected = React.useCallback((id: string, status: number) => {
    if (pending.current?.id === id && pending.current.state === 'submitted' && status >= 400 && status < 500 && status !== 408) {
      pending.current.state = 'rejected'
    }
  }, [])

  return { referenceFor, clearRejected }
}
