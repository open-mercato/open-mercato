import * as React from 'react'
import { getCurrentOrganizationScope, getCurrentOrganizationScopeVersion, readRequestOrganizationScope, type OrganizationScopeChangedDetail } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'

export type PreviewCheck = {
  element: HTMLDivElement
  ready: boolean
  run: () => Promise<boolean>
}

function sameScope(left: OrganizationScopeChangedDetail, right: OrganizationScopeChangedDetail) {
  return left.organizationId === right.organizationId && left.tenantId === right.tenantId
}

function createScopeCheck(version: number) {
  const initial = getCurrentOrganizationScope()
  let expected = readRequestOrganizationScope()
  if (expected && (initial.organizationId || initial.tenantId)) expected = initial
  let acceptedVersion = version
  return () => {
    const currentVersion = getCurrentOrganizationScopeVersion()
    const current = readRequestOrganizationScope()
    const selected = getCurrentOrganizationScope()
    if (acceptedVersion !== currentVersion) {
      const firstTenantResolution = acceptedVersion === 0 && currentVersion === 1
        && !initial.organizationId && !initial.tenantId
        && expected?.organizationId && !expected.tenantId
        && current?.organizationId === expected.organizationId && current.tenantId && sameScope(selected, current)
      if (!firstTenantResolution) return false
      expected = current
      acceptedVersion = currentVersion
    }
    if (!current) return expected === null
    if (expected && !sameScope(expected, current)) return false
    if ((!expected || selected.organizationId || selected.tenantId) && !sameScope(selected, current)) return false
    expected ??= current
    return true
  }
}

export function useIdentifierPreviews(enabled = true) {
  const scopeVersion = useOrganizationScopeVersion()
  const draftVersion = React.useRef<number | undefined>(undefined)
  const version = draftVersion.current ?? scopeVersion
  const isScopeCurrent = React.useMemo(() => createScopeCheck(version), [version])
  const latest = React.useRef(0)
  const [revision, setRevision] = React.useState(0)
  const previews = React.useMemo(() => {
    const checks = new Set<PreviewCheck>()
    let submission: PreviewCheck[] | undefined

    function onInputCapture() {
      draftVersion.current ??= version
      cancelSubmission()
    }

    function onDirtyChange(dirty: boolean) {
      if (dirty) onInputCapture()
    }

    function recordEdit() {
      onInputCapture()
      latest.current += 1
      setRevision(latest.current)
    }

    function cancelSubmission() {
      submission = undefined
    }

    function register(check: PreviewCheck) {
      checks.add(check)
      onInputCapture()
      return () => {
        checks.delete(check)
        cancelSubmission()
      }
    }

    async function onSubmitCapture(event: React.FormEvent<HTMLElement>) {
      const form = event.target
      if (!(form instanceof HTMLFormElement) || event.defaultPrevented) return
      const loading = form.querySelector<HTMLElement>('[data-company-section-pending]')
      if (loading) {
        event.preventDefault()
        event.stopPropagation()
        loading.focus()
        return
      }
      const pending = [...checks].filter((check) => check.element.closest('form') === form && (!check.ready || !isScopeCurrent()))
      if (!pending.length) return
      event.preventDefault()
      event.stopPropagation()
      if (submission) return
      submission = pending
      const scope = getCurrentOrganizationScopeVersion()
      const warnings = await Promise.all(pending.map((check) => check.run()))
      if (submission !== pending) return
      cancelSubmission()
      if (!form.isConnected || scope !== getCurrentOrganizationScopeVersion()) return
      const firstWarning = pending[warnings.indexOf(true)]
      if (firstWarning) {
        window.requestAnimationFrame(() => { if (checks.has(firstWarning)) firstWarning.element.focus() })
      } else {
        form.requestSubmit()
      }
    }

    return { enabled, register, cancelSubmission, onDirtyChange, onInputCapture, onSubmitCapture, recordEdit, isScopeCurrent }
  }, [enabled, isScopeCurrent, version])

  function assertCurrent(t: TranslateFn) {
    if (!isScopeCurrent()) throw createCrudFormError(t('customers.identifiers.errors.scopeChanged'))
    if (revision !== latest.current) throw createCrudFormError(t('customers.identifiers.errors.draftChanged'))
  }

  return { previews, assertCurrent }
}

export type IdentifierPreviews = ReturnType<typeof useIdentifierPreviews>['previews']
