"use client"

/**
 * Shown on a tenant-wide settings screen to an admin who holds the write
 * feature but not in every organization of the tenant: the server answers
 * `canWrite: false` and refuses the save, so the screen stays read-only and
 * says why instead of offering a Save that can only fail.
 */

import * as React from 'react'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { useT } from '@open-mercato/shared/lib/i18n/context'

export function readCanWrite(value: unknown): boolean | null {
  if (typeof value !== 'object' || value === null || !('canWrite' in value)) return null
  const canWrite = (value as { canWrite: unknown }).canWrite
  return typeof canWrite === 'boolean' ? canWrite : null
}

export function TenantWideReadOnlyNotice({ className, message }: { className?: string; message?: string }) {
  const t = useT()
  return (
    <Alert status="information" style="lighter" className={className} data-testid="tenant-wide-read-only-notice">
      <AlertDescription>
        {message ??
          t(
            'agent_orchestrator.settings.tenantWideReadOnly',
            'These settings apply to every organization in this tenant. Only an administrator with access to all of its organizations can change them.',
          )}
      </AlertDescription>
    </Alert>
  )
}
