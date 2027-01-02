import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { FormSubmission } from '../data/entities'
import type { RuntimePrincipal } from './runtime-principal'
import type { SubmissionService } from '../services/submission-service'

type Respondent = Pick<RuntimePrincipal, 'source' | 'principal'>
type SubmissionScope = Pick<RuntimePrincipal, 'tenantId' | 'organizationId'>

type SubmissionWrites = Pick<SubmissionService, 'start' | 'save' | 'submit' | 'reopen'> & {
  assign_actor: SubmissionService['assignActor']
  revoke_actor: SubmissionService['revokeActor']
}

type SubmissionResults = {
  [Name in keyof SubmissionWrites]: Awaited<ReturnType<SubmissionWrites[Name]>>
}

export type SubmissionCommandContext = CommandRuntimeContext & {
  submissionResults?: Partial<SubmissionResults>
  respondent?: Respondent
  submissionTarget?: Record<string, unknown>
  beforeSubmissionWrite?: () => Promise<void>
  beforeSubmissionCommit?: (trx: EntityManager, submission: FormSubmission) => Promise<void>
}

export function submissionContext(
  container: CommandRuntimeContext['container'],
  request: Request,
  scope: SubmissionScope
    & {
      organizationScope?: CommandRuntimeContext['organizationScope']
      organizationIds?: string[]
    }
    & ({ auth: NonNullable<CommandRuntimeContext['auth']> } | Respondent),
): SubmissionCommandContext {
  return {
    container,
    request,
    auth: 'auth' in scope
      ? { ...scope.auth, tenantId: scope.tenantId, orgId: scope.organizationId }
      : null,
    respondent: 'auth' in scope ? undefined : { source: scope.source, principal: scope.principal },
    tenantId: scope.tenantId,
    organizationScope: scope.organizationScope ?? null,
    selectedOrganizationId: scope.organizationId,
    organizationIds: scope.organizationIds ? [...scope.organizationIds] : [scope.organizationId],
  }
}

/** Keep the full service response (including decrypted answers) local to this request.
 * The bus stores its identifier-only command result for operation recovery. */
export async function executeSubmissionCommand<Name extends keyof SubmissionWrites>(
  ctx: SubmissionCommandContext,
  name: Name,
  input: Parameters<SubmissionWrites[Name]>[0],
): Promise<SubmissionResults[Name]> {
  const submissionResults: Partial<SubmissionResults> = {}
  const commandBus = ctx.container.resolve<CommandBus>('commandBus')
  const executionContext: SubmissionCommandContext = { ...ctx, submissionResults, submissionTarget: { ...input } }
  await commandBus.execute(`forms.submission.${name}`, {
    ctx: executionContext,
    input,
    metadata: ctx.respondent ? { replayable: false, context: { respondent: ctx.respondent } } : undefined,
  })
  if (!(name in submissionResults)) throw new Error('[internal] Missing submission command response')
  return submissionResults[name] as SubmissionResults[Name]
}
