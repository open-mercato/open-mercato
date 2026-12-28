import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { notificationTypes as serverNotificationTypes } from '../notifications'
import { warrantyClaimsNotificationTypes as clientNotificationTypes } from '../notifications.client'

function moduleSource(relativePath: string): string {
  return readFileSync(join(__dirname, '..', relativePath), 'utf8')
}

describe('strict review follow-up contracts', () => {
  it('registers escalated notifications consistently on the server and client', () => {
    const server = serverNotificationTypes.find((entry) => entry.type === 'warranty_claims.claim.escalated')
    const client = clientNotificationTypes.find((entry) => entry.type === 'warranty_claims.claim.escalated')
    const rendererSource = moduleSource('widgets/notifications/WarrantyClaimNotificationRenderer.tsx')

    expect(server).toMatchObject({ icon: 'alarm-clock', severity: 'warning' })
    expect(client).toMatchObject({ icon: 'alarm-clock', severity: 'warning' })
    expect(rendererSource).toContain("'warranty_claims.claim.escalated': {")
    expect(rendererSource).toContain('Icon: AlarmClock')
  })

  it('keeps portal list visuals on semantic tokens and supported scale values', () => {
    const source = moduleSource('frontend/[orgSlug]/portal/claims/page.tsx')

    expect(source).toContain('<ClaimStatusBadge status={row.original.status} />')
    expect(source).not.toMatch(/#[0-9a-f]{3,8}/i)
    expect(source).not.toMatch(/(?:text|bg|border)-\[[^\]]+\]/)
    expect(source).not.toContain('rounded-2xl')
  })

  it('reloads scope-sensitive detail data and submits live dictionary form values', () => {
    const detailSource = moduleSource('backend/warranty_claims/[id]/page.tsx')
    const settingsSource = moduleSource('backend/warranty_claims/settings/page.tsx')

    expect(detailSource).toContain('const scopeVersion = useOrganizationScopeVersion()')
    expect(detailSource).toContain('}, [id, loadEvents, scopeVersion, t])')
    expect(settingsSource).toContain("event.currentTarget.querySelector('form')?.requestSubmit()")
    expect(settingsSource).not.toContain('void submitForm(currentValues)')
  })

  it('validates claimed quantity instead of silently defaulting invalid input', () => {
    const source = moduleSource('backend/warranty_claims/create/page.tsx')

    expect(source).toContain("t('warranty_claims.form.lines.error.qtyPositive'")
    expect(source).toContain('lines.some((line) => parsePositiveNumber(line.qtyClaimed) === null)')
  })

  it('keeps strict follow-up reads, compensation, and design values hardened', () => {
    const registrationSource = moduleSource('api/registrations/route.ts')
    const portalSource = moduleSource('api/portal/claims/route.ts')
    const kpiSource = moduleSource('backend/components/ClaimsKpiStrip.tsx')
    const stageSource = moduleSource('backend/components/ClaimStageProgress.tsx')

    expect(registrationSource).toContain('const existing = await findOneWithDecryption(')
    expect(portalSource).toContain('compensation failed — orphaned draft claim')
    expect(portalSource).not.toContain('.catch(() => undefined)')
    expect(kpiSource).toContain('hover:bg-muted/30')
    expect(kpiSource).not.toContain('hover:bg-muted/40')
    expect(stageSource).toContain('className="size-4"')
    expect(stageSource).not.toContain('size-3.5')
  })

  it('keeps terminal council API, undo, accessibility, and notification contracts hardened', () => {
    const claimsSource = moduleSource('commands/claims.ts')
    const portalSource = moduleSource('api/portal/claims/route.ts')
    const suggestSource = moduleSource('api/ai/suggest/route.ts')
    const registrationsSource = moduleSource('backend/warranty_claims/registrations/page.tsx')
    const settingsSource = moduleSource('backend/warranty_claims/settings/page.tsx')
    const notificationClientSource = moduleSource('notifications.client.ts')
    const notificationRendererSource = moduleSource('widgets/notifications/WarrantyClaimNotificationRenderer.tsx')
    const integrationHelpersSource = moduleSource('__integration__/helpers.ts')
    const commandSharedSource = moduleSource('commands/shared.ts')
    const portalClaimsSource = moduleSource('api/portal/claims/route.ts')
    const riskSource = moduleSource('lib/risk.ts')
    const claimsQueueSource = moduleSource('widgets/dashboard/claims-queue/widget.client.tsx')

    expect(claimsSource).toContain("emitLineUndoCrud(ctx, 'deleted', line)")
    expect(portalSource).toContain(".where('id', 'in', orderLineIds)")
    expect(portalSource).toContain('if (isMissingSalesTableError(err)) return new Map()')
    expect(suggestSource).toContain('schema: triageSuggestionSchema')
    expect(suggestSource).not.toContain('schema: z.unknown()')
    expect(registrationsSource).toContain('formatDisplayDate(toUtcDateInputValue(value), locale || undefined)')
    expect(settingsSource).toContain('htmlFor={startInputId}')
    expect(settingsSource).toContain('htmlFor={holidayInputId}')
    expect(notificationClientSource).toContain("'message-square-reply'")
    expect(notificationRendererSource).not.toContain('>·</span>')
    expect(integrationHelpersSource).toContain("claim.status === 'resolved'")
    expect(integrationHelpersSource).toContain("toStatus: 'closed'")
    expect(integrationHelpersSource).toContain("claim.status === 'closed'")
    expect(integrationHelpersSource).toContain("toStatus: 'in_review'")
    expect(commandSharedSource).toContain('await emitCrudSideEffects({')
    expect(commandSharedSource).toContain("indexer: { entityType: 'warranty_claims:warranty_claim' }")
    expect(commandSharedSource).toContain('await flushCrudSideEffects(dataEngine)')
    expect(portalClaimsSource).toContain("import { decimalToString, sumDecimals } from '@open-mercato/shared/lib/decimal'")
    expect(portalClaimsSource).toContain('creditTotal: decimalToString(sumDecimals(lines.map((line) => line.creditAmount ?? 0)))')
    expect(riskSource).toContain('const windowStart = riskWindowStart(now)')
    expect(claimsQueueSource).toContain('text-sm text-status-error-text')
    expect(notificationRendererSource).not.toContain('role="button"')
  })
})
