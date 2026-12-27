import { redirect } from 'next/navigation'
import type { EntityManager } from '@mikro-orm/postgresql'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { onboardingVerifySchema } from '../../../data/validators'
import { OnboardingService } from '../../../lib/service'
import { ONBOARDING_PROCESSING_LOCK_MS } from '../../../lib/provisioning-lease'
import { hasPersistedWorkspace, runOnboardingIdentity } from '../../../lib/tenant-continuation'
import VerifyPageClient from './VerifyPageClient'

export const dynamic = 'force-dynamic'

type SearchParamsInput =
  | Promise<Record<string, string | string[] | undefined>>
  | Record<string, string | string[] | undefined>
  | undefined

type Props = {
  searchParams?: SearchParamsInput
}

function extractToken(resolvedSearchParams: Record<string, string | string[] | undefined> | undefined): string {
  const raw = resolvedSearchParams?.token
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0]
  return ''
}

export default async function OnboardingVerifyPage({ searchParams }: Props) {
  const onboardingEnabled = parseBooleanToken(process.env.SELF_SERVICE_ONBOARDING_ENABLED ?? '') === true
  if (!onboardingEnabled) {
    return <VerifyPageClient onboardingEnabled={false} status="invalid" />
  }

  const resolvedSearchParams = searchParams ? await searchParams : undefined
  const token = extractToken(resolvedSearchParams)
  const parsed = onboardingVerifySchema.safeParse({ token })
  if (!parsed.success) {
    return <VerifyPageClient onboardingEnabled={true} status="invalid" />
  }

  const pageState = await runOnboardingIdentity(async () => {
    let container: Awaited<ReturnType<typeof createRequestContainer>>
    try {
      container = await createRequestContainer()
    } catch (error) {
      if (error instanceof Error && error.message.includes('[Bootstrap]')) {
        return { kind: 'redirect-api' as const }
      }
      throw error
    }
    try {
      const em = container.resolve('em') as EntityManager
      const service = new OnboardingService(em)
      const request = await service.findByToken(parsed.data.token)
      if (!request) {
        return { kind: 'invalid' as const }
      }
      if (request.expiresAt <= new Date() && request.status !== 'completed') {
        return { kind: 'invalid' as const }
      }
      if (request.tenantId && !await hasPersistedWorkspace(em, request)) {
        return { kind: 'invalid' as const }
      }
      if (request.status === 'completed' && request.tenantId) {
        return { kind: 'redirect-api' as const }
      }
      if (request.status === 'processing') {
        const processingStartedAt = request.processingStartedAt?.getTime() ?? 0
        const processingFresh = processingStartedAt > Date.now() - ONBOARDING_PROCESSING_LOCK_MS
        if (processingFresh && !request.tenantId) {
          return { kind: 'processing' as const }
        }
        if (request.tenantId) {
          return { kind: 'redirect-api' as const }
        }
        return {
          kind: 'pending' as const,
          email: request.email,
          firstName: request.firstName,
          lastName: request.lastName,
          organizationName: request.organizationName,
        }
      }
      if (request.status !== 'pending') {
        return { kind: 'invalid' as const }
      }
      return {
        kind: 'pending' as const,
        email: request.email,
        firstName: request.firstName,
        lastName: request.lastName,
        organizationName: request.organizationName,
      }
    } finally {
      await container.dispose()
    }
  })

  if (pageState.kind === 'redirect-api') {
    redirect(`/api/onboarding/onboarding/verify?token=${encodeURIComponent(parsed.data.token)}`)
  }
  if (pageState.kind === 'processing') {
    return <VerifyPageClient onboardingEnabled={true} status="processing" token={parsed.data.token} />
  }
  if (pageState.kind === 'invalid') {
    return <VerifyPageClient onboardingEnabled={true} status="invalid" />
  }

  return (
    <VerifyPageClient
      onboardingEnabled={true}
      status="pending"
      token={parsed.data.token}
      email={pageState.email}
      initialFirstName={pageState.firstName}
      initialLastName={pageState.lastName}
      initialOrganizationName={pageState.organizationName}
    />
  )
}
