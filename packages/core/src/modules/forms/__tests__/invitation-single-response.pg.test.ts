/**
 * One personal invitation stores one response, against a real PostgreSQL.
 *
 * Starts of the same invitation queue on its row, so the first one creates the
 * submission and the others resume it, and a revoke that commits first refuses
 * the start. Also checks who the portal events of a submission are addressed to.
 *
 * Gated on OM_FORMS_PG_URL — a throwaway database, since the suite drops and
 * recreates the forms tables. Never point it at a development or shared
 * database. Run it with, for example:
 *
 *   docker run -d --rm --name om-forms-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=om \
 *     -p 54373:5432 postgres:18-alpine
 *   OM_FORMS_PG_URL=postgres://postgres:postgres@127.0.0.1:54373/om \
 *     yarn workspace @open-mercato/core jest invitation-single-response.pg
 */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import {
  Form,
  FormDistribution,
  FormInvitation,
  FormSubmission,
  FormSubmissionActor,
  FormSubmissionRevision,
  FormVersion,
} from '../data/entities'
import { resolvePortalSubmissionRecipients } from '../lib/portal-submission-recipients'
import { defaultFieldTypeRegistry } from '../schema/field-type-registry'
import { DistributionService } from '../services/distribution-service'
import { generateRawInvitationToken, hashInvitationToken } from '../services/distribution-token'
import { FormVersionCompiler } from '../services/form-version-compiler'
import { RolePolicyService } from '../services/role-policy-service'
import { SubmissionService } from '../services/submission-service'

const PG_URL = process.env.OM_FORMS_PG_URL ?? ''
const ROUNDS = Number(process.env.OM_FORMS_RACE_ROUNDS ?? '25')
const PARALLEL = Number(process.env.OM_FORMS_RACE_PARALLEL ?? '6')
const maybe = PG_URL ? describe : describe.skip

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }

maybe('a personal invitation stores one response against PostgreSQL', () => {
  jest.setTimeout(300_000)
  let orm: MikroORM
  let distributionId: string
  const originalSecret = process.env.FORMS_DISTRIBUTION_TOKEN_SECRET

  beforeAll(async () => {
    process.env.FORMS_DISTRIBUTION_TOKEN_SECRET = 'test-single-response-secret'
    orm = await MikroORM.init({
      clientUrl: PG_URL,
      entities: [
        Form, FormDistribution, FormInvitation, FormSubmission, FormSubmissionActor, FormSubmissionRevision, FormVersion,
      ],
      metadataProvider: ReflectMetadataProvider,
      allowGlobalContext: true,
      debug: false,
      pool: { min: 0, max: PARALLEL * 3 + 2 },
    })
    await orm.schema.refresh()
    await orm.em.getConnection().execute('drop table if exists customer_users')
    await orm.em.getConnection().execute(`create table customer_users (
      id uuid primary key, tenant_id uuid not null, organization_id uuid not null,
      is_active boolean not null, deleted_at timestamptz null
    )`)
    distributionId = await seedForm()
  }, 60_000)

  afterAll(async () => {
    await orm?.close(true)
    if (originalSecret === undefined) delete process.env.FORMS_DISTRIBUTION_TOKEN_SECRET
    else process.env.FORMS_DISTRIBUTION_TOKEN_SECRET = originalSecret
  })

  async function seedForm(): Promise<string> {
    const em = orm.em.fork()
    const now = new Date()
    const formId = randomUUID()
    const versionId = randomUUID()
    em.persist([
      em.create(Form, {
        id: formId, ...scope, key: 'consent_form', name: 'Consent', status: 'active', defaultLocale: 'en',
        supportedLocales: ['en'], currentPublishedVersionId: versionId, createdBy: randomUUID(), createdAt: now, updatedAt: now,
      }),
      em.create(FormVersion, {
        id: versionId, ...scope, formId, versionNumber: 1, status: 'published', roles: ['participant'],
        schema: {
          type: 'object',
          'x-om-roles': ['participant'],
          'x-om-default-actor-role': 'participant',
          properties: {
            name: { type: 'string', 'x-om-type': 'text', 'x-om-editable-by': ['participant'], 'x-om-visible-to': ['participant'] },
          },
        },
        uiSchema: {}, schemaHash: 'hash', registryVersion: 'v1:test', createdAt: now, updatedAt: now,
      }),
    ])
    const distribution = em.create(FormDistribution, {
      id: randomUUID(), ...scope, formId, mode: 'personal', status: 'active', defaultLocale: 'en', responseCount: 0,
      requireCustomerAuth: false, allowMultipleSubmissions: false, createdBy: randomUUID(), createdAt: now, updatedAt: now,
    })
    em.persist(distribution)
    await em.flush()
    return distribution.id
  }

  async function seedInvitation(): Promise<{ id: string; token: string }> {
    const em = orm.em.fork()
    const token = generateRawInvitationToken()
    const now = new Date()
    const invitation = em.create(FormInvitation, {
      id: randomUUID(), distributionId, ...scope, status: 'sent', tokenHash: hashInvitationToken(token),
      sendCount: 1, createdAt: now, updatedAt: now,
    })
    em.persist(invitation)
    await em.flush()
    return { id: invitation.id, token }
  }

  function requestService(): DistributionService {
    const em = orm.em.fork() as EntityManager
    const submissionService = new SubmissionService({
      emFactory: () => em,
      formVersionCompiler: new FormVersionCompiler({ registry: defaultFieldTypeRegistry }),
      encryptionService: {
        encrypt: async (_organizationId: string, plain: Buffer) => plain,
        decrypt: async (_organizationId: string, cipher: Buffer) => cipher,
        currentKeyVersion: async () => 1,
      } as never,
      rolePolicyService: new RolePolicyService(),
      emitEvent: async () => undefined,
    })
    return new DistributionService({ emFactory: () => em, submissionService, emitEvent: async () => undefined })
  }

  const readInvitation = (id: string) => orm.em.fork().findOneOrFail(FormInvitation, { id })
  const readSubmissions = (id: string) => orm.em.fork().find(FormSubmission, { subjectId: id })
  const revoke = (id: string) => orm.em.fork().nativeUpdate(FormInvitation, { id }, { status: 'revoked' })

  it(`gives ${PARALLEL} parallel starts one submission (${ROUNDS} rounds)`, async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const invitation = await seedInvitation()
      const results = await Promise.all(Array.from({ length: PARALLEL }, async () => {
        const service = requestService()
        return service.beginAnonymous(await service.resolveByToken(invitation.token))
      }))

      const submissions = await readSubmissions(invitation.id)
      expect(submissions).toHaveLength(1)
      expect(new Set(results.map((result) => result.view.submission.id))).toEqual(new Set([submissions[0].id]))
      expect(await readInvitation(invitation.id)).toMatchObject({ status: 'started', submissionId: submissions[0].id })
    }
  })

  it('refuses a start once a revoke is committed and keeps the invitation revoked', async () => {
    const invitation = await seedInvitation()
    const service = requestService()
    const resolved = await service.resolveByToken(invitation.token)
    await revoke(invitation.id)

    await expect(service.beginAnonymous(resolved)).rejects.toMatchObject({ code: 'GONE', httpStatus: 410 })
    expect(await readSubmissions(invitation.id)).toHaveLength(0)
    expect(await readInvitation(invitation.id)).toMatchObject({ status: 'revoked', submissionId: null })
  })

  it(`ends revoked whenever a start and a revoke race (${ROUNDS} rounds)`, async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const invitation = await seedInvitation()
      const service = requestService()
      const start = async () => service.beginAnonymous(await service.resolveByToken(invitation.token))
      const [started] = await Promise.allSettled([start(), revoke(invitation.id)])

      expect((await readInvitation(invitation.id)).status).toBe('revoked')
      expect(await readSubmissions(invitation.id)).toHaveLength(started.status === 'fulfilled' ? 1 : 0)
    }
  })

  it('addresses portal events to active customer actors and to no staff or anonymous actor', async () => {
    const submissionId = randomUUID()
    const customer = randomUUID()
    const revoked = randomUUID()
    const inactive = randomUUID()
    const otherOrganization = randomUUID()
    const staff = randomUUID()
    const em = orm.em.fork()
    for (const [id, organizationId, active] of [
      [customer, ORG_ID, true], [revoked, ORG_ID, true], [inactive, ORG_ID, false], [otherOrganization, randomUUID(), true],
    ] as const) {
      await em.getConnection().execute(
        'insert into customer_users (id, tenant_id, organization_id, is_active) values (?, ?, ?, ?)',
        [id, TENANT_ID, organizationId, active],
      )
    }
    const now = new Date()
    em.persist([customer, revoked, inactive, otherOrganization, staff].map((userId) => em.create(FormSubmissionActor, {
      submissionId, organizationId: ORG_ID, userId, role: 'participant', assignedAt: now,
      revokedAt: userId === revoked ? now : null, createdAt: now, updatedAt: now,
    })))
    await em.flush()

    await expect(resolvePortalSubmissionRecipients(em, { submissionId, ...scope })).resolves.toEqual([customer])
    await expect(resolvePortalSubmissionRecipients(em, { submissionId, ...scope, tenantId: randomUUID() })).resolves.toEqual([])
  })
})
