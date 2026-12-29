import { headers } from 'next/headers'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOnboardingLegalEntity } from '../../lib/optionalLegalServices'
import OnboardingPageClient from './OnboardingPageClient'

export const dynamic = 'force-dynamic'

export default async function OnboardingPage() {
  const onboardingEnabled = parseBooleanToken(process.env.SELF_SERVICE_ONBOARDING_ENABLED ?? '') === true
  let legalEntity = null
  try {
    const [requestHeaders, container] = await Promise.all([
      headers(),
      createRequestContainer(),
    ])
    legalEntity = await resolveOnboardingLegalEntity(container, requestHeaders)
  } catch {
    legalEntity = null
  }

  return <OnboardingPageClient onboardingEnabled={onboardingEnabled} legalEntity={legalEntity} />
}
