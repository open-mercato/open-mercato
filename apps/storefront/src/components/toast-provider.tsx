'use client'

import type { ReactNode } from 'react'
import { Toast } from '@open-mercato/storefront-ui/primitives/toast'

/** `Toast` is a namespace object, so its provider has to be rendered from a client module. */
export function ToastProvider({ dismissLabel, children }: { dismissLabel: string; children: ReactNode }) {
  return <Toast.Provider dismissLabel={dismissLabel}>{children}</Toast.Provider>
}
