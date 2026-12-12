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
    expect(validated.dataClasses[0]?.id).toBe('documents.user_links')
    expect(validated.dataClasses[0]?.identifierKinds).toEqual(['user_id', 'person_id'])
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
