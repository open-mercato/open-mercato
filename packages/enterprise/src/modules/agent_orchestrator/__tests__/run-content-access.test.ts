/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import {
  assertRunContentAccess,
  canViewExecutionContent,
  canViewRunContent,
  createRunContentViewer,
  resolveEvalCaseContentAccess,
  resolveEvalCaseRunContentAccess,
  resolveReferencedRunContentAccess,
  PROPOSAL_REVIEW_FEATURE,
  RunContentForbiddenError,
  type RunContentViewer,
} from '../lib/access/runContentAccess'
import { redactRunContent, redactRunSpan, type RunContentKind } from '../lib/access/runContentRedaction'
import { rejectRunContentFilters, redactProposalRows } from '../lib/access/runContentList'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key })),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG = '22222222-2222-4222-8222-222222222223'
const USER = '33333333-3333-4333-8333-333333333333'
const OTHER_USER = '33333333-3333-4333-8333-333333333334'
const API_KEY = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '55555555-5555-4555-8555-555555555555'
const CASE_ID = '66666666-6666-4666-8666-666666666666'
const CONTENT_FEATURE = 'agent_orchestrator.trace.view_content'

type Row = Record<string, unknown>
type Grants = string[] | Record<string, string[]>

const SESSION = { sub: USER, tenantId: TENANT, orgId: ORG } as unknown as NonNullable<AuthContext>
const KEY_SESSION = {
  sub: `api_key:${API_KEY}`,
  isApiKey: true,
  keyId: API_KEY,
  userId: USER,
  tenantId: TENANT,
  orgId: ORG,
} as unknown as NonNullable<AuthContext>

function containerWith(grants: Grants, em?: EntityManager): AwilixContainer {
  const loadAcl = async (_principalId: string, scope: { organizationId: string | null }) => ({
    isSuperAdmin: false,
    features: Array.isArray(grants) ? grants : grants[scope.organizationId ?? ''] ?? [],
    organizations: null,
  })
  return {
    resolve: (name: string) => {
      if (name === 'rbacService') return { loadAcl }
      if (name === 'em' && em) return em
      throw new Error(`[internal] ${name} is not registered in this test`)
    },
  } as unknown as AwilixContainer
}

const viewerWith = (grants: Grants, auth = SESSION): RunContentViewer =>
  createRunContentViewer(containerWith(grants), auth, TENANT)

function emWith(rows: Record<string, Row[]> = {}): EntityManager {
  const em = {
    fork: () => em,
    find: async (entity: { name: string }, where: Row) =>
      (rows[entity.name] ?? []).filter((row) =>
        Object.entries(where).every(([key, expected]) => {
          if (!(key in row)) return true
          const allowed = (expected as { $in?: unknown[] } | null)?.$in
          return allowed ? allowed.includes(row[key]) : row[key] === expected
        }),
      ),
  }
  return em as unknown as EntityManager
}

const runOf = (fields: Row = {}): Row => ({
  id: RUN_ID,
  tenantId: TENANT,
  organizationId: ORG,
  source: 'runtime',
  invokerKind: 'user',
  invokerUserId: USER,
  ...fields,
})

describe('who may read the content of a run', () => {
  it.each([
    ['the user who started it', SESSION, {}, true],
    ['the acting user of the workflow that started it', SESSION, { invokerKind: 'workflow' }, true],
    ['another user', SESSION, { invokerUserId: OTHER_USER }, false],
    ['the key that started it', KEY_SESSION, { invokerKind: 'api_key', invokerUserId: null, invokerApiKeyId: API_KEY }, true],
    ['the owner of the key that started it', SESSION, { invokerKind: 'api_key', invokerUserId: USER, invokerApiKeyId: API_KEY }, false],
    ['a key whose owner started it', KEY_SESSION, {}, false],
    ['the user an agent token acted for', SESSION, { invokerKind: 'agent_token' }, false],
    ['anybody, when a schedule started it', SESSION, { invokerKind: 'schedule', invokerUserId: null }, false],
    ['anybody, when the trace was ingested without a starter', SESSION, { invokerKind: null, invokerUserId: null }, false],
  ])('%s', async (_name, auth, fields, expected) => {
    const visible = await canViewRunContent(emWith(), viewerWith(['agent_orchestrator.trace.view'], auth), runOf(fields))
    expect(visible).toBe(expected)
  })

  it.each([[CONTENT_FEATURE], ['agent_orchestrator.*'], ['*']])('a holder of %s reads every run', async (feature) => {
    const run = runOf({ invokerKind: 'schedule', invokerUserId: null })
    await expect(canViewRunContent(emWith(), viewerWith([feature]), run)).resolves.toBe(true)
  })

  it('counts the grant only in the organization of the run', async () => {
    const viewer = viewerWith({ [ORG]: [CONTENT_FEATURE], [OTHER_ORG]: ['agent_orchestrator.trace.view'] })
    const foreign = { invokerUserId: OTHER_USER }
    await expect(canViewRunContent(emWith(), viewer, runOf(foreign))).resolves.toBe(true)
    await expect(canViewRunContent(emWith(), viewer, runOf({ ...foreign, organizationId: OTHER_ORG }))).resolves.toBe(false)
  })

  it('treats a caller whose permissions cannot be loaded as holding none', async () => {
    const container = {
      resolve: () => {
        throw new Error('[internal] unavailable')
      },
    } as unknown as AwilixContainer
    const viewer = createRunContentViewer(container, SESSION, TENANT)
    await expect(canViewRunContent(emWith(), viewer, runOf({ invokerUserId: OTHER_USER }))).resolves.toBe(false)
  })

  it('refuses an action that re-uses the content of a hidden run', async () => {
    const viewer = viewerWith([])
    await expect(assertRunContentAccess(emWith(), viewer, runOf())).resolves.toBeUndefined()
    await expect(assertRunContentAccess(emWith(), viewer, runOf({ invokerUserId: OTHER_USER }))).rejects.toThrow(
      RunContentForbiddenError,
    )
  })
})

describe('rows that only point at a run', () => {
  it('follow the run, and are hidden when the run is missing', async () => {
    const em = emWith({ AgentRun: [runOf()] })
    const refs = [
      { runId: RUN_ID, organizationId: ORG },
      { runId: '55555555-5555-4555-8555-555555555559', organizationId: ORG },
      { runId: null, organizationId: ORG },
    ]
    await expect(resolveReferencedRunContentAccess(em, viewerWith([]), refs)).resolves.toEqual([true, false, false])
    await expect(resolveReferencedRunContentAccess(em, viewerWith([CONTENT_FEATURE]), refs)).resolves.toEqual([
      true,
      true,
      true,
    ])
  })
})

describe('eval cases and their replays', () => {
  const evalCase = (sourceType: string, sourceId: string | null) => ({
    id: CASE_ID,
    organizationId: ORG,
    sourceType,
    sourceId,
  })
  const foreignRun = runOf({ invokerUserId: OTHER_USER })

  it('an authored or imported case is readable by every reader of the route', async () => {
    const cases = [evalCase('manual', null)]
    await expect(resolveEvalCaseContentAccess(emWith(), viewerWith([]), cases)).resolves.toEqual(new Set([CASE_ID]))
  })

  it.each([
    ['golden_run', RUN_ID, {}],
    ['correction', 'correction-1', { AgentCorrection: [{ id: 'correction-1', agentRunId: RUN_ID }] }],
  ])('a case drafted from a %s keeps the rule of that run', async (sourceType, sourceId, extraRows) => {
    const cases = [evalCase(sourceType, sourceId)]
    const own = emWith({ AgentRun: [runOf()], ...extraRows })
    const foreign = emWith({ AgentRun: [foreignRun], ...extraRows })
    await expect(resolveEvalCaseContentAccess(own, viewerWith([]), cases)).resolves.toEqual(new Set([CASE_ID]))
    await expect(resolveEvalCaseContentAccess(foreign, viewerWith([]), cases)).resolves.toEqual(new Set())
    await expect(resolveEvalCaseContentAccess(foreign, viewerWith([CONTENT_FEATURE]), cases)).resolves.toEqual(
      new Set([CASE_ID]),
    )
  })

  it('starting a replay does not open a case drafted from a run of somebody else', async () => {
    const sourceRunId = '55555555-5555-4555-8555-555555555551'
    const replay = runOf({ source: 'eval' })
    const rows = (sourceStarter: string) => ({
      AgentRun: [runOf({ id: sourceRunId, invokerUserId: sourceStarter })],
      AgentEvalCaseRun: [{ id: 'case-run', agentRunId: RUN_ID, evalCaseId: CASE_ID, suiteRunId: 'suite' }],
      AgentEvalCase: [evalCase('golden_run', sourceRunId)],
    })
    await expect(canViewRunContent(emWith(rows(OTHER_USER)), viewerWith([]), replay)).resolves.toBe(false)
    await expect(canViewRunContent(emWith(rows(USER)), viewerWith([]), replay)).resolves.toBe(true)
  })

  it('shows a replay that never produced a run to the person who started the suite', async () => {
    const caseRuns = [{ id: 'case-run', organizationId: ORG, agentRunId: null }]
    await expect(resolveEvalCaseRunContentAccess(emWith(), viewerWith([]), caseRuns, USER)).resolves.toEqual(
      new Set(['case-run']),
    )
    await expect(resolveEvalCaseRunContentAccess(emWith(), viewerWith([]), caseRuns, OTHER_USER)).resolves.toEqual(
      new Set(),
    )
  })
})

describe('process executions', () => {
  it.each([
    ['manual', USER, true],
    ['manual', OTHER_USER, false],
    ['schedule', USER, false],
  ])('a %s start by %s', async (kind, ref, expected) => {
    const execution = { organizationId: ORG, triggeredBy: { kind, ref } }
    await expect(canViewExecutionContent(viewerWith([]), execution)).resolves.toBe(expected)
  })

  it('a start by an API key belongs to that key, not to its owner', async () => {
    const startedBy = (ref: string) => ({ organizationId: ORG, triggeredBy: { kind: 'manual', ref } })
    await expect(canViewExecutionContent(viewerWith([], KEY_SESSION), startedBy(KEY_SESSION.sub))).resolves.toBe(true)
    await expect(canViewExecutionContent(viewerWith([], KEY_SESSION), startedBy(USER))).resolves.toBe(false)
    await expect(canViewExecutionContent(viewerWith([]), startedBy(KEY_SESSION.sub))).resolves.toBe(false)
  })
})

describe('the serializer', () => {
  it('keeps the metadata and the keys of a hidden run, and says that it is hidden', () => {
    const run = { id: RUN_ID, agentId: 'a', status: 'error', input: { a: 1 }, output: { b: 2 }, errorMessage: 'x' }
    expect(redactRunContent('run', run, false)).toEqual({
      id: RUN_ID,
      agentId: 'a',
      status: 'error',
      input: null,
      output: null,
      errorMessage: null,
      contentRedacted: true,
    })
    expect(redactRunContent('run', run, true)).toEqual({ ...run, contentRedacted: false })
  })

  it('blanks snake_case list rows the same way', () => {
    const row = { id: 'call', tool_name: 'deals.get_deal', request_summary: { a: 1 }, error_message: 'x' }
    expect(redactRunContent('toolCall', row, false)).toEqual({
      id: 'call',
      tool_name: 'deals.get_deal',
      request_summary: null,
      error_message: null,
      contentRedacted: true,
    })
  })

  it('hides the input and failure reason of an execution and keeps the subject that names the case', () => {
    const execution = { input: { a: 1 }, failureReason: 'x', subjectTitle: 'Claim 7', subjectFacets: { owner: 'Anna' } }
    expect(redactRunContent('execution', execution, false)).toEqual({
      input: null,
      failureReason: null,
      subjectTitle: 'Claim 7',
      subjectFacets: { owner: 'Anna' },
      contentRedacted: true,
    })
  })

  it.each<[RunContentKind, string]>([
    ['run', 'agent_run'],
    ['toolCall', 'agent_tool_call'],
    ['evalResult', 'agent_eval_result'],
    ['guardrailCheck', 'agent_guardrail_check'],
    ['contextBundle', 'agent_context_bundle'],
    ['proposal', 'agent_proposal'],
    ['artifact', 'agent_run_artifact'],
    ['review', 'agent_run_review'],
    ['evalCase', 'agent_eval_case'],
    ['evalCaseRun', 'agent_eval_case_run'],
    ['execution', 'process_instance'],
  ])('hides a column of a %s as soon as the encryption map names it', (kind, entity) => {
    jest.isolateModules(() => {
      jest.doMock('../encryption', () => ({
        defaultEncryptionMaps: [
          { entityId: `agent_orchestrator:${entity}`, fields: [{ field: 'newly_encrypted' }] },
        ],
      }))
      const isolated = jest.requireActual<typeof import('../lib/access/runContentRedaction')>(
        '../lib/access/runContentRedaction',
      )
      expect(isolated.runContentColumns(kind)).toContain('newly_encrypted')
    })
    jest.dontMock('../encryption')
  })

  it('keeps only known metadata attributes of a span', () => {
    const span = {
      name: 'chat',
      kind: 'llm',
      attributes: { 'gen_ai.request.model': 'model-a', 'vendor.prompt': 'text' },
    }
    expect(redactRunSpan(span, false)).toEqual({
      name: 'chat',
      kind: 'llm',
      attributes: { 'gen_ai.request.model': 'model-a' },
      contentRedacted: true,
    })
    expect(redactRunSpan(span, true).attributes).toEqual(span.attributes)
  })
})

describe('list helpers', () => {
  it('refuse a filter over a content column and accept one over metadata', async () => {
    const filterOn = (field: string) => ({
      'filter[logic]': 'and',
      'filter[conditions][0][field]': field,
      'filter[conditions][0][op]': 'contains',
      'filter[conditions][0][value]': 'x',
    })
    await expect(rejectRunContentFilters('run', filterOn('input'))).rejects.toMatchObject({ status: 400 })
    await expect(rejectRunContentFilters('run', filterOn('errorMessage'))).rejects.toMatchObject({ status: 400 })
    await expect(rejectRunContentFilters('run', filterOn('status'))).resolves.toBeUndefined()
  })

  it('show a proposal to a reviewer who may decide on it, and hide it from a reader who may not', async () => {
    const input = { dealId: 'DEAL-7', note: 'call Anna' }
    const em = emWith({ AgentRun: [runOf({ invokerUserId: OTHER_USER, input })] })
    const ctxWith = (grants: string[]) =>
      ({ auth: SESSION, container: containerWith(grants, em), organizationIds: [ORG] }) as unknown as CrudCtx
    const proposal = () => ({ id: 'p', organization_id: ORG, run_id: RUN_ID, disposition: 'pending', payload: { a: 1 } })

    const forReviewer = [proposal()]
    await redactProposalRows(ctxWith([PROPOSAL_REVIEW_FEATURE]), forReviewer)
    expect(forReviewer[0]).toMatchObject({ payload: { a: 1 }, contentRedacted: false, subjectRef: 'DEAL-7' })
    expect(JSON.stringify(forReviewer[0])).not.toContain('call Anna')

    const forReader = [proposal()]
    await redactProposalRows(ctxWith(['agent_orchestrator.proposals.view']), forReader)
    expect(forReader[0]).toMatchObject({
      disposition: 'pending',
      payload: null,
      contentRedacted: true,
      subjectRef: null,
    })
  })

  it.each([
    ['the input names no case', { note: 'call Anna' }, null],
    ['the run has no input', null, null],
    ['the named value is long', { reference: 'x'.repeat(500) }, 'x'.repeat(120)],
  ])('return one short case reference with a proposal when %s', async (_name, input, expected) => {
    const em = emWith({ AgentRun: [runOf({ invokerUserId: OTHER_USER, input })] })
    const ctx = {
      auth: SESSION,
      container: containerWith([PROPOSAL_REVIEW_FEATURE], em),
      organizationIds: [ORG],
    } as unknown as CrudCtx
    const rows: Row[] = [{ id: 'p', organization_id: ORG, run_id: RUN_ID, disposition: 'pending', payload: null }]
    await redactProposalRows(ctx, rows)
    expect(rows[0].subjectRef).toBe(expected)
  })
})
