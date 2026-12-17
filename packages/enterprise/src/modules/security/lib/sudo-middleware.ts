import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import type { SudoChallengeService } from '../services/SudoChallengeService'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

type SudoRequiredBody = {
  error: 'sudo_required'
  message: string
  challengeUrl: '/api/security/sudo/challenge'
}

export class SudoRequiredError extends Error {
  readonly statusCode = 403
  readonly body: SudoRequiredBody

  constructor(targetIdentifier: string) {
    super(`Sudo authentication required for: ${targetIdentifier}`)
    this.name = 'SudoRequiredError'
    this.body = {
      error: 'sudo_required',
      message: this.message,
      challengeUrl: '/api/security/sudo/challenge',
    }
  }
}

export function isSudoRequiredError(error: unknown): error is SudoRequiredError {
  if (
    !error || typeof error !== 'object'
    || !('name' in error) || error.name !== 'SudoRequiredError'
    || !('message' in error) || typeof error.message !== 'string'
    || !('statusCode' in error) || error.statusCode !== 403
    || !('body' in error) || !error.body || typeof error.body !== 'object'
  ) return false

  const { body } = error
  return 'error' in body && body.error === 'sudo_required'
    && 'message' in body && typeof body.message === 'string'
    && 'challengeUrl' in body && body.challengeUrl === '/api/security/sudo/challenge'
}

export async function requireSudo(
  req: Request,
  targetIdentifier: string,
  context?: Pick<CommandRuntimeContext, 'auth' | 'container'>,
): Promise<void> {
  const auth = context ? context.auth : await getAuthFromRequest(req)
  if (!auth?.sub) {
    throw new SudoRequiredError(targetIdentifier)
  }

  const container = context?.container ?? await createRequestContainer()
  const sudoChallengeService = container.resolve<SudoChallengeService>('sudoChallengeService')
  const protection = await sudoChallengeService.isProtected(targetIdentifier, auth.tenantId, auth.orgId)
  if (!protection.protected) return

  const token = req.headers.get('x-sudo-token')
  if (!token) {
    throw new SudoRequiredError(targetIdentifier)
  }

  const valid = await sudoChallengeService.validateToken(token, targetIdentifier, {
    expectedUserId: auth.sub,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
  })

  if (!valid) {
    throw new SudoRequiredError(targetIdentifier)
  }
}
