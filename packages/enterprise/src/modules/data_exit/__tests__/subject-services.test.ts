import type { PrivacyHandler } from '@open-mercato/shared/modules/privacy'
import { createContainer } from 'awilix'
import { recordSubjectDsrAction } from '../lib/subjectAudit'
import { estimateSubjects } from '../lib/subjectEstimator'
import { buildMaskedSubjectLabel, maskEmail, maskIdentifierValue, maskName, maskPhone } from '../lib/subjectMasking'
import { buildSubjectPrivacyRegistry } from '../lib/subjectRegistry'
import { resolveSubjects } from '../lib/subjectResolver'

describe('subject masking', () => {
  it('masks email, phone, name and identifiers without leaking full values', () => {
    expect(maskEmail('jane.doe@example.com')).toBe('j***@e******.com')
    expect(maskPhone('+48 600 123 456')).toBe('+48 *** ** 56')
    expect(maskName('Jane Doe')).toBe('J*** D**')
    expect(maskIdentifierValue('national_id', '90010112345')).toBe('9***45')
    expect(
      buildMaskedSubjectLabel({ displayName: 'Jane Doe', email: 'jane@example.com', fallbackId: 'id-1' }),
    ).toBe('J*** D**, j***@e******.com')
  })
})

describe('subject registry, resolver, estimator and audit', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const modules = [
    {
      id: 'customers',
      privacy: {
        dataClasses: [
          {
            id: 'customers.people',
            subjectKinds: ['customers:person'],
            tables: ['customer_entities'],
            handler: 'customersPrivacyHandler',
            eraseMode: 'delete' as const,
            identifierKinds: ['email', 'person_id'],
          },
        ],
      },
    },
    {
      id: 'auth',
      privacy: {
        dataClasses: [
          {
            id: 'auth.users',
            subjectKinds: ['auth:user'],
            tables: ['users'],
            handler: 'authPrivacyHandler',
            eraseMode: 'delete' as const,
            identifierKinds: ['email', 'user_id'],
          },
        ],
      },
    },
    {
      id: 'forms',
      privacy: {
        dataClasses: [
          {
            id: 'forms.submissions',
            subjectKinds: ['customers:person'],
            tables: ['form_submissions'],
            handler: 'formsPrivacyHandler',
            eraseMode: 'delete' as const,
            identifierKinds: ['email'],
          },
        ],
      },
    },
    { id: 'example' },
  ]

  it('lists only identifier kinds declared by enabled classes and tracks notCovered modules', () => {
    const registry = buildSubjectPrivacyRegistry(modules)
    expect(registry.identifierKinds.map((k) => k.kind)).toEqual(['email', 'user_id', 'person_id'])
    expect(registry.notCovered).toEqual([{ moduleId: 'example', reason: 'no_privacy_declaration' }])
  })

  it('resolves candidates with masked labels and unchecks secondary auth:user matches by default', async () => {
    const registry = buildSubjectPrivacyRegistry(modules)
    const handlers: Record<string, PrivacyHandler> = {
      customersPrivacyHandler: {
        findSubjects: async () => [{ kind: 'customers:person', id: 'person-1' }],
        exportSubject: async () => ({
          sections: [{ key: 'person', records: [{ displayName: 'Jane Doe', primaryEmail: 'jane@example.com' }] }],
        }),
      },
      authPrivacyHandler: {
        findSubjects: async () => [{ kind: 'auth:user', id: 'user-1' }],
        exportSubject: async () => ({
          sections: [{ key: 'users', records: [{ name: 'Jane Admin', email: 'jane@example.com' }] }],
        }),
      },
    }

    const result = await resolveSubjects(
      { container: {} as any, registry, resolveHandler: (dc) => handlers[dc.handler] ?? null },
      { scope: { tenantId }, identifiers: [{ kind: 'email', value: 'Jane@Example.com' }] },
    )

    expect(result.unmatchedKinds).toEqual([])
    expect(result.scanIncomplete).toBe(false)
    expect(result.subjects).toEqual([
      {
        kind: 'customers:person',
        id: 'person-1',
        maskedLabel: 'J*** D**, j***@e******.com',
        matchedBy: [{ kind: 'email', moduleId: 'customers' }],
        defaultSelected: true,
      },
      {
        kind: 'auth:user',
        id: 'user-1',
        maskedLabel: 'J*** A***, j***@e******.com',
        matchedBy: [{ kind: 'email', moduleId: 'auth' }],
        defaultSelected: false,
      },
    ])
  })

  it('throws unknown_identifier_kind when no enabled module declares the kind', async () => {
    const registry = buildSubjectPrivacyRegistry(modules)
    await expect(
      resolveSubjects(
        { container: {} as any, registry, resolveHandler: () => null },
        { scope: { tenantId }, identifiers: [{ kind: 'national_id', value: '90010112345' }] },
      ),
    ).rejects.toThrow(/Unknown identifier kind/)
  })

  it.each([false, true])('reports failed lookup classes once and preserves matches (all fail: %s)', async (allFail) => {
    const registry = buildSubjectPrivacyRegistry(modules.slice(0, 2))
    const rejectLookup = async () => {
      throw new Error('Lookup failed')
    }
    const exportSubject = async () => ({ sections: [] })
    const handlers: Record<string, PrivacyHandler> = {
      authPrivacyHandler: { findSubjects: rejectLookup, exportSubject },
      customersPrivacyHandler: {
        findSubjects: allFail ? rejectLookup : async () => [{ kind: 'customers:person', id: 'person-1' }],
        exportSubject,
      },
    }

    const result = await resolveSubjects(
      { container: createContainer(), registry, resolveHandler: (dataClass) => handlers[dataClass.handler] ?? null },
      {
        scope: { tenantId },
        identifiers: [
          { kind: 'email', value: 'jane@example.com' },
          { kind: 'email', value: 'jane@second.example.com' },
        ],
      },
    )

    expect(result.scanIncomplete).toBe(true)
    expect(result.lookupFailures).toEqual([
      { classId: 'auth.users', moduleId: 'auth' },
      ...(allFail ? [{ classId: 'customers.people', moduleId: 'customers' }] : []),
    ])
    expect(result.subjects.map(({ id }) => id)).toEqual(allFail ? [] : ['person-1'])
  })

  it('estimates via countSubject when present and falls back to capped full_read otherwise', async () => {
    const registry = buildSubjectPrivacyRegistry(modules)
    const handlers: Record<string, PrivacyHandler> = {
      customersPrivacyHandler: {
        countSubject: async () => ({ sections: [{ key: 'person', records: 3 }], files: 2, bytes: 1024 }),
        exportSubject: async () => ({ sections: [] }),
      },
      formsPrivacyHandler: {
        exportSubject: async () => ({
          sections: [{ key: 'submissions', records: [{ id: 1 }, { id: 2 }, { id: 3 }] }],
          files: [{ attachmentId: 'att-1', fileName: 'a.pdf' }],
        }),
      },
    }

    const estimate = await estimateSubjects(
      {
        container: {} as any,
        registry,
        resolveHandler: (dc) => handlers[dc.handler] ?? null,
        fullReadCap: 2,
      },
      { scope: { tenantId }, subjects: [{ kind: 'customers:person', id: 'person-1' }] },
    )

    expect(estimate.classes).toEqual([
      {
        classId: 'customers.people',
        moduleId: 'customers',
        sections: [{ key: 'person', records: 3 }],
        records: 3,
        files: 2,
        bytes: 1024,
        method: 'count',
        capped: false,
        status: 'ok',
      },
      {
        classId: 'forms.submissions',
        moduleId: 'forms',
        sections: [{ key: 'submissions', records: 2 }],
        records: 2,
        files: 1,
        bytes: null,
        method: 'full_read',
        capped: true,
        status: 'ok',
      },
    ])
    expect(estimate.totals).toEqual({ records: 5, files: 3, bytes: 1024 })
    expect(estimate.notCovered).toEqual([{ moduleId: 'example', reason: 'no_privacy_declaration' }])
  })

  it('writes DSR audit action logs with kinds and counts only (never raw values)', async () => {
    const log = jest.fn(async () => {})
    const container = {
      hasRegistration: (k: string) => k === 'actionLogService',
      resolve: () => ({ log }),
    } as any

    await recordSubjectDsrAction(container, {
      action: 'resolve',
      tenantId,
      organizationId: null,
      actorUserId: 'admin-1',
      identifierKinds: ['email', 'national_id'],
      subjectCount: 0,
    })

    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        commandId: 'data_exit.subject.resolve',
        context: {
          identifierKinds: ['email', 'national_id'],
          subjectCount: 0,
        },
      }),
    )
  })
})
