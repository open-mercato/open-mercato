import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import {
  DocumentEntityLink,
  DocumentFavorite,
  DocumentShare,
  DocumentWatcher,
} from '../data/entities'
import { createDocumentsPrivacyHandler, ERASED_DOCUMENT_LINK_LABEL } from '../lib/privacy'
import privacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const PERSON_ID = '44444444-4444-4444-8444-444444444444'
const DOC_ID = '55555555-5555-4555-8555-555555555555'

describe('documents privacy', () => {
  it('validates privacy declaration', () => {
    const validated = validatePrivacyDeclaration('documents', privacy)
    const userLinks = validated.dataClasses.find(({ id }) => id === 'documents.user_links')
    expect(userLinks?.identifierKinds).toEqual(['user_id', 'person_id'])
    expect(userLinks?.capabilities).toContain('retention')
    const claimedTables = validated.dataClasses.flatMap(({ tables }) => tables)
    expect(claimedTables.length).toBe(new Set(claimedTables).size)
  })

  it('deletes favorites, watchers, and user shares for auth:user', async () => {
    const fav = Object.assign(new DocumentFavorite(), {
      id: '66666666-6666-4666-8666-666666666661',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      documentId: DOC_ID,
      userId: USER_ID,
    })
    const watch = Object.assign(new DocumentWatcher(), {
      id: '66666666-6666-4666-8666-666666666662',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      documentId: DOC_ID,
      userId: USER_ID,
    })
    const share = Object.assign(new DocumentShare(), {
      id: '66666666-6666-4666-8666-666666666663',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      documentId: DOC_ID,
      principalType: 'user',
      principalId: USER_ID,
      permission: 'editor',
    })

    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === DocumentFavorite) return [fav]
        if (entity === DocumentWatcher) return [watch]
        if (entity === DocumentShare) return [share]
        return []
      }),
      count: jest.fn(async () => 0),
      nativeDelete: jest.fn(async () => 1),
      flush: jest.fn(async () => undefined),
    }

    const handler = createDocumentsPrivacyHandler(em as never)
    const result = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'auth:user', id: USER_ID },
        lookup: {},
      },
      { dryRun: false, mode: 'anonymize' },
    )

    expect(result.deleted).toBe(3)
    expect(em.nativeDelete).toHaveBeenCalledTimes(3)
  })

  it('retains shares and links created for others while deleting shares granted to the subject', async () => {
    const subject = { kind: 'auth:user', id: USER_ID }
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    const received = Object.assign(new DocumentShare(), {
      id: '66666666-6666-4666-8666-666666666664',
      principalType: 'user',
      principalId: USER_ID,
      createdByUserId: USER_ID,
    })
    const em = {
      find: jest.fn(async (entity: unknown) => entity === DocumentShare ? [received] : []),
      count: jest.fn(async () => 1),
      nativeDelete: jest.fn(async () => 1),
    }
    const handler = createDocumentsPrivacyHandler(em as never)
    const request = { scope, subject, lookup: {} }

    await expect(handler.countSubject!(request)).resolves.toMatchObject({
      sections: [
        { key: 'document_shares', records: 2 },
        { key: 'document_entity_links', records: 1 },
      ],
    })

    const strict = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })
    expect(strict.blockers).toEqual([
      expect.objectContaining({ table: 'document_shares', count: 1, requiresRootRef: subject }),
      expect.objectContaining({ table: 'document_entity_links', count: 1, requiresRootRef: subject }),
    ])
    expect(em.nativeDelete).not.toHaveBeenCalled()

    const fallback = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true })
    expect(fallback.retained).toEqual([
      expect.objectContaining({ table: 'document_shares', count: 1, requiresRootRef: subject }),
      expect.objectContaining({ table: 'document_entity_links', count: 1, requiresRootRef: subject }),
    ])
    expect(fallback.deleted).toBe(1)
    expect(em.nativeDelete).toHaveBeenCalledTimes(1)
    expect(em.nativeDelete).toHaveBeenCalledWith(DocumentShare, { id: { $in: [received.id] } })
    expect(em.count).toHaveBeenCalledWith(DocumentShare, {
      ...scope,
      $or: [{
        createdByUserId: USER_ID,
        $or: [{ principalType: { $ne: 'user' } }, { principalId: { $ne: USER_ID } }],
      }],
    })
    expect(em.count).toHaveBeenCalledWith(DocumentEntityLink, { ...scope, createdByUserId: USER_ID })
  })

  it('replaces document_entity_links labelSnapshot with placeholder for customers:person', async () => {
    const link = Object.assign(new DocumentEntityLink(), {
      id: '77777777-7777-4777-8777-777777777771',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      documentId: DOC_ID,
      customerEntityId: PERSON_ID,
      customerKind: 'person',
      labelSnapshot: 'Jan Kowalski',
      hrefSnapshot: `/backend/customers/people/${PERSON_ID}`,
      source: 'chip',
    })

    const em = {
      find: jest.fn(async (entity: unknown) => (entity === DocumentEntityLink ? [link] : [])),
      nativeDelete: jest.fn(async () => 0),
      flush: jest.fn(async () => undefined),
    }

    const handler = createDocumentsPrivacyHandler(em as never)
    const result = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customers:person', id: PERSON_ID },
        lookup: {},
      },
      { dryRun: false, mode: 'anonymize' },
    )

    expect(result.anonymized).toBe(1)
    expect(link.labelSnapshot).toBe(ERASED_DOCUMENT_LINK_LABEL)
    expect(link.customerEntityId).toBe(PERSON_ID)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })
})
