import cli from '../cli'
import * as containerModule from '@open-mercato/shared/lib/di/container'
import * as encryption from '@open-mercato/shared/lib/encryption/find'
import * as runStore from '../lib/runStore'
import type { DataExitRun } from '../data/entities'
import * as cliAuth from '../lib/cliAuth'
import * as runHooks from '../lib/runHooks'
import * as runService from '../lib/runService'
import * as runWorker from '../lib/runWorker'
import * as erasureService from '../lib/subjectErasureService'
import {
  parseExportArgs,
  parseIdentifierPair,
  parseSubjectEraseArgs,
  parseSubjectExportArgs,
  parseSubjectPair,
} from '../lib/cliArgs'
import { authorizeCliOperator } from '../lib/cliAuth'

describe('data_exit subject-erase and subject-export CLI parsing', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000010'
  const runId = '00000000-0000-4000-8000-000000000201'
  const personId = '00000000-0000-4000-8000-000000000101'

  it('registers subject-erase and subject-export commands in cli export', () => {
    const names = cli.map((c) => c.command)
    expect(names).toContain('subject-erase')
    expect(names).toContain('subject-export')
  })

  it('parses multi-colon subject pairs and identifier pairs cleanly', () => {
    expect(parseSubjectPair(`customers:person:${personId}`)).toEqual({
      kind: 'customers:person',
      id: personId,
    })
    expect(parseIdentifierPair('email:jane+tag@example.com')).toEqual({
      kind: 'email',
      value: 'jane+tag@example.com',
    })
    expect(() => parseSubjectPair('invalid')).toThrow()
    expect(() => parseIdentifierPair('invalid')).toThrow()
  })

  it('parses preview, apply, batch, approval, retry, and certificate invocations', () => {
    const preview = parseSubjectEraseArgs([
      '--tenant',
      tenantId,
      '--organization',
      orgId,
      '--mode',
      'hard_delete',
      '--policy',
      'fallback_anonymize',
      '--subject',
      `customers:person:${personId}`,
    ])
    expect(preview.apply).toBe(false)
    expect(preview.mode).toBe('hard_delete')
    expect(preview.policy).toBe('fallback_anonymize')
    expect(preview.subjects).toEqual([{ kind: 'customers:person', id: personId }])

    // --apply without --plan-hash / --confirm fails validation
    expect(() =>
      parseSubjectEraseArgs([
        '--tenant',
        tenantId,
        '--mode',
        'anonymize',
        '--subject',
        `customers:person:${personId}`,
        '--apply',
      ]),
    ).toThrow('data_exit.erasure.cli.missingApplyConfirmation')

    // --approve requires --plan-hash and --confirm
    const approve = parseSubjectEraseArgs([
      '--tenant',
      tenantId,
      '--approve',
      runId,
      '--plan-hash',
      'v1.token.sig',
      '--confirm',
      'ANONYMIZE 1 SUBJECT',
    ])
    expect(approve.approveRunId).toBe(runId)
    expect(approve.planHash).toBe('v1.token.sig')

    // --certificate
    const cert = parseSubjectEraseArgs(['--tenant', tenantId, '--certificate', runId, '--out', 'cert.json'])
    expect(cert.certificateRunId).toBe(runId)
    expect(cert.out).toBe('cert.json')

    // --subjects-file cannot be mixed with --subject
    expect(() =>
      parseSubjectEraseArgs([
        '--tenant',
        tenantId,
        '--mode',
        'anonymize',
        '--subjects-file',
        'list.txt',
        '--subject',
        `customers:person:${personId}`,
      ]),
    ).toThrow('data_exit.erasure.cli.mixedTargetSources')
  })

  it('parses subject-export args with explicit preview, identifier lookup, explicit apply+planHash, and status', () => {
    // Explicit preview with --identifier only
    const preview = parseSubjectExportArgs([
      '--tenant',
      tenantId,
      '--preview',
      '--identifier',
      'email:jane@example.com',
      '--no-files',
    ])
    expect(preview.preview).toBe(true)
    expect(preview.apply).toBe(false)
    expect(preview.subjects).toEqual([])
    expect(preview.identifiers).toEqual([{ kind: 'email', value: 'jane@example.com' }])
    expect(preview.includeFiles).toBe(false)

    // --apply requires reviewed --subject and --plan-hash
    expect(() =>
      parseSubjectExportArgs(['--tenant', tenantId, '--identifier', 'email:jane@example.com', '--apply']),
    ).toThrow('data_exit.export.cli.missingReviewedSubject')

    expect(() =>
      parseSubjectExportArgs(['--tenant', tenantId, '--subject', `customers:person:${personId}`, '--apply']),
    ).toThrow('data_exit.export.cli.missingPlanHash')

    const applyArgs = parseSubjectExportArgs([
      '--tenant',
      tenantId,
      '--organization',
      orgId,
      '--actor',
      personId,
      '--subject',
      `customers:person:${personId}`,
      '--apply',
      '--plan-hash',
      'v1.exporttoken.sig',
    ])
    expect(applyArgs.apply).toBe(true)
    expect(applyArgs.planHash).toBe('v1.exporttoken.sig')
    expect(applyArgs.actorUserId).toBe(personId)

    const statusArgs = parseSubjectExportArgs(['--tenant', tenantId, '--status', runId])
    expect(statusArgs.statusRunId).toBe(runId)
  })

  it('accepts the gdpr_return profile in plain mode with an archive password and rejects encrypted mode or missing password', () => {
    expect(parseExportArgs(['--tenant', tenantId, '--store']).profile).toBe('standard')
    expect(parseExportArgs(['--tenant', tenantId, '--profile', 'gdpr_return', '--archive-password', 'StrongPass123', '--store'])).toMatchObject({
      profile: 'gdpr_return',
      mode: 'plain',
      archivePassword: 'StrongPass123',
    })
    expect(() => parseExportArgs(['--tenant', tenantId, '--profile', 'gdpr_return', '--store']))
      .toThrow('Archive password (--archive-password) is required for plain (decrypted) exports.')
    expect(() => parseExportArgs(['--tenant', tenantId, '--profile', 'gdpr_return', '--mode', 'encrypted', '--store']))
      .toThrow('data_exit.export.cli.gdprReturnRequiresPlain')
  })

  it('preserves the original subject-export invocation and requires a UUID for confirmed apply', () => {
    const argv = ['--tenant', tenantId, '--subject', `customers:person:${personId}`]
    expect(parseSubjectExportArgs(argv)).toMatchObject({ preview: false, apply: false })
    expect(() => parseSubjectExportArgs([...argv, '--apply', '--plan-hash', 'confirmed-plan']))
      .toThrow('data_exit.export.cli.missingActor')
    expect(() => parseSubjectExportArgs([...argv, '--preview', '--apply']))
      .toThrow('data_exit.export.cli.conflictingModes')
    expect(() => parseSubjectExportArgs(['--tenant', tenantId, '--identifier', 'email:user@example.com']))
      .toThrow('data_exit.export.cli.unresolvedTargets')
  })

  it('enforces scoped operator RBAC grants in authorizeCliOperator', async () => {
    const allowedContainer = {
      resolve: (key: string) => {
        if (key === 'rbacService') {
          return {
            resolveFeatureOrganizationAccess: async () => ({
              unrestricted: false,
              filterOrganizationIds: (orgs: Array<{ id: string }>) => orgs.filter((o) => o.id === orgId).map((o) => o.id),
            }),
          }
        }
        if (key === 'em') {
          return {
            getConnection: () => ({
              execute: async () => [{ id: orgId }],
            }),
          }
        }
        return undefined
      },
    } as any

    await expect(
      authorizeCliOperator(allowedContainer, {
        actorUserId: personId,
        tenantId,
        organizationId: orgId,
        requiredFeatures: ['data_exit.subject_export'],
      }),
    ).resolves.toBeUndefined()

    const deniedContainer = {
      resolve: (key: string) => {
        if (key === 'rbacService') {
          return {
            resolveFeatureOrganizationAccess: async () => ({
              unrestricted: false,
              filterOrganizationIds: () => [],
            }),
          }
        }
        if (key === 'em') {
          return {
            getConnection: () => ({
              execute: async () => [{ id: orgId }],
            }),
          }
        }
        return undefined
      },
    } as any

    await expect(
      authorizeCliOperator(deniedContainer, {
        actorUserId: personId,
        tenantId,
        organizationId: orgId,
        requiredFeatures: ['data_exit.subject_export'],
      }),
    ).rejects.toThrow(/lacks required grant/)
  })
})

describe('Data Exit CLI execution', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const actorId = '00000000-0000-4000-8000-000000000010'
  const personId = '00000000-0000-4000-8000-000000000101'
  const runId = '00000000-0000-4000-8000-000000000201'
  const command = cli.find((entry) => entry.command === 'subject-erase')!
  const applyArgs = [
    '--tenant', tenantId, '--mode', 'anonymize',
    '--subject', `customers:person:${personId}`,
    '--apply', '--plan-hash', 'confirmed-plan', '--confirm', 'ANONYMIZE 1 SUBJECT',
  ]
  let previousExitCode: typeof process.exitCode

  beforeEach(() => {
    previousExitCode = process.exitCode
    process.exitCode = undefined
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    jest.spyOn(containerModule, 'createRequestContainer').mockResolvedValue(
      { resolve: () => ({}) } as unknown as Awaited<ReturnType<typeof containerModule.createRequestContainer>>,
    )
    jest.spyOn(cliAuth, 'authorizeCliOperator').mockResolvedValue(undefined)
    jest.spyOn(encryption, 'findOneWithDecryption').mockResolvedValue({ id: actorId })
    jest.spyOn(runHooks, 'createRunLifecycleHooks').mockReturnValue(
      {} as ReturnType<typeof runHooks.createRunLifecycleHooks>,
    )
    jest.spyOn(runService, 'createRunWorkerDeps').mockReturnValue(
      {} as ReturnType<typeof runService.createRunWorkerDeps>,
    )
  })

  afterEach(() => {
    process.exitCode = previousExitCode
    jest.restoreAllMocks()
  })

  it.each([
    ['incomplete', 'incomplete'],
    ['failed', 'failed, resumable'],
    ['cancelled', 'cancelled, resumable'],
  ] as const)('reports only standalone resume capability for a %s subject export', async (status, expected) => {
    const run = { id: runId, tenantId, kind: 'subject', status, mode: 'plain', resumable: true }
    const em = { fork: () => ({ findOne: async () => run, find: async () => [] }) }
    jest.mocked(containerModule.createRequestContainer).mockResolvedValue(
      { resolve: () => em } as unknown as Awaited<ReturnType<typeof containerModule.createRequestContainer>>,
    )
    await cli.find((entry) => entry.command === 'status')!.run([runId])
    expect(console.log).toHaveBeenCalledWith(`Run ${runId}: ${expected}`)
  })

  it('refuses submission without an operator before calling the service', async () => {
    const submitErasure = jest.fn()
    jest.spyOn(erasureService, 'createDataExitSubjectErasureService').mockReturnValue(
      { submitErasure } as unknown as ReturnType<typeof erasureService.createDataExitSubjectErasureService>,
    )

    await command.run(applyArgs)

    expect(process.exitCode).toBe(1)
    expect(submitErasure).not.toHaveBeenCalled()
  })

  it('rejects a run from a different organization before invoking the service', async () => {
    const service = jest.spyOn(erasureService, 'createDataExitSubjectErasureService')
    const runOrg = '00000000-0000-4000-8000-000000000022'
    const actorOrg = '00000000-0000-4000-8000-000000000011'
    jest.spyOn(runStore, 'findRun').mockResolvedValue({
      id: runId, tenantId, organizationId: runOrg, kind: 'subject_delete',
    } as DataExitRun)

    await command.run(['--tenant', tenantId, '--organization', actorOrg, '--actor', actorId, '--reject', runId])

    expect(process.exitCode).toBe(1)
    expect(service).not.toHaveBeenCalled()
  })

  it.each(['--approval-preview', '--reject', '--retry', '--certificate'])(
    'checks stored organization and mode grants for %s',
    async (action) => {
      const organizationId = '00000000-0000-4000-8000-000000000022'
      const service = jest.spyOn(erasureService, 'createDataExitSubjectErasureService')
      jest.spyOn(runStore, 'findRun').mockResolvedValue({
        id: runId, tenantId, organizationId, kind: 'subject_delete', erasurePolicy: 'fallback_anonymize',
      } as DataExitRun)
      const authorize = jest.spyOn(cliAuth, 'authorizeCliOperator').mockRejectedValue(new Error('missing delete grant'))

      await command.run(['--tenant', tenantId, '--actor', actorId, action, runId])

      expect(authorize).toHaveBeenCalledWith(expect.anything(), {
        tenantId,
        organizationId,
        actorUserId: actorId,
        requiredFeatures: [
          'data_exit.view', 'data_exit.subject_delete', 'data_exit.subject_anonymize',
          ...(['--approval-preview', '--reject'].includes(action) ? ['data_exit.subject_erasure_approve'] : []),
        ],
      })
      expect(process.exitCode).toBe(1)
      expect(service).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['deferred', 3],
    ['failed', 2],
    ['cancelled', 2],
    ['exhausted', 2],
  ] as const)('preserves the nonzero exit code for %s', async (outcome, exitCode) => {
    const submitErasure = jest.fn().mockResolvedValue({ status: 'queued', runId })
    jest.spyOn(erasureService, 'createDataExitSubjectErasureService').mockReturnValue(
      { submitErasure } as unknown as ReturnType<typeof erasureService.createDataExitSubjectErasureService>,
    )
    const processRun = jest.spyOn(runWorker, 'processDataExitRun')
    if (outcome === 'exhausted') processRun.mockRejectedValue(new Error('worker failed'))
    else processRun.mockResolvedValue({ outcome })

    await command.run([...applyArgs, '--actor', actorId])

    expect(submitErasure).toHaveBeenCalledWith(
      expect.objectContaining({ actorUserId: actorId, tenantId }),
      expect.any(Object),
    )
    expect(process.exitCode).toBe(exitCode)
  })
})
