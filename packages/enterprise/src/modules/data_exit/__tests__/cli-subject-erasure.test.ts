import cli from '../cli'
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
    ).toThrow(/--plan-hash/)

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
    ).toThrow(/cannot be combined/)
  })

  it('parses subject-export args with dry-run default, identifier lookup, explicit apply+planHash, and status', () => {
    // Dry-run default with --identifier only
    const preview = parseSubjectExportArgs([
      '--tenant',
      tenantId,
      '--identifier',
      'email:jane@example.com',
      '--no-files',
    ])
    expect(preview.apply).toBe(false)
    expect(preview.subjects).toEqual([])
    expect(preview.identifiers).toEqual([{ kind: 'email', value: 'jane@example.com' }])
    expect(preview.includeFiles).toBe(false)

    // --apply requires reviewed --subject and --plan-hash
    expect(() =>
      parseSubjectExportArgs(['--tenant', tenantId, '--identifier', 'email:jane@example.com', '--apply']),
    ).toThrow(/reviewed --subject/)

    expect(() =>
      parseSubjectExportArgs(['--tenant', tenantId, '--subject', `customers:person:${personId}`, '--apply']),
    ).toThrow(/--plan-hash/)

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

  it('parses --profile gdpr_return on scope export/estimate CLI args', () => {
    const standard = parseExportArgs(['--tenant', tenantId, '--store'])
    expect(standard.profile).toBe('standard')
    const gdpr = parseExportArgs(['--tenant', tenantId, '--mode', 'plain', '--profile', 'gdpr_return', '--store'])
    expect(gdpr.profile).toBe('gdpr_return')
    expect(gdpr.mode).toBe('plain')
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
