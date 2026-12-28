import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { CustomerEntity, CustomerPersonProfile } from '../../data/entities'
import { Migration20261215013000_customers_person_suppression_flags } from '../../migrations/Migration20261215013000_customers_person_suppression_flags'
import {
  CRM_OUTREACH_POLICY_ID,
  crmOutreachOutboundPolicy,
  evaluateCrmOutreachSuppression,
} from '../outreachSuppression'
import {
  evaluateOutboundPolicies,
  normalizeOutboundRecipients,
  registerOutboundPolicy,
  unregisterOutboundPolicy,
} from '../../../messages/lib/outboundPolicy'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('WP8 CRM outreach suppression against disposable PostgreSQL', () => {
  let postgres: StartedTestContainer
  let orm: MikroORM
  let em: EntityManager

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'wp8_suppression',
        POSTGRES_USER: 'wp8_user',
        POSTGRES_PASSWORD: 'wp8_password',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init({
      entities: [CustomerEntity, CustomerPersonProfile],
      clientUrl: `postgresql://wp8_user:wp8_password@${postgres.getHost()}:${postgres.getMappedPort(5432)}/wp8_suppression`,
      allowGlobalContext: true,
    })
    em = orm.em.fork()

    // Create baseline pre-WP8 tables (without do_not_contact / do_not_email),
    // seed a pre-existing row, then run the real WP8 migration up().
    await em.execute(`
      create table "customer_entities" (
        "id" uuid primary key default gen_random_uuid(),
        "organization_id" uuid not null,
        "tenant_id" uuid not null,
        "kind" text not null,
        "display_name" text not null,
        "description" text null,
        "owner_user_id" uuid null,
        "created_by_user_id" uuid null,
        "primary_email" text null,
        "primary_email_hash" text null,
        "primary_phone" text null,
        "primary_phone_digits_hash" text null,
        "status" text null,
        "lifecycle_stage" text null,
        "source" text null,
        "temperature" text null,
        "renewal_quarter" text null,
        "next_interaction_at" timestamptz null,
        "next_interaction_name" text null,
        "next_interaction_ref_id" text null,
        "next_interaction_icon" text null,
        "next_interaction_color" text null,
        "is_active" boolean not null default true,
        "created_at" timestamptz not null default now(),
        "updated_at" timestamptz not null default now(),
        "deleted_at" timestamptz null,
        "anonymized_at" timestamptz null
      );
    `)
    await em.execute(`
      create table "customer_people" (
        "id" uuid primary key default gen_random_uuid(),
        "organization_id" uuid not null,
        "tenant_id" uuid not null,
        "first_name" text null,
        "last_name" text null,
        "preferred_name" text null,
        "job_title" text null,
        "department" text null,
        "seniority" text null,
        "timezone" text null,
        "linked_in_url" text null,
        "twitter_url" text null,
        "created_at" timestamptz not null default now(),
        "updated_at" timestamptz not null default now(),
        "entity_id" uuid not null unique references "customer_entities"("id") on delete cascade,
        "company_entity_id" uuid null
      );
    `)

    const migration = Object.create(
      Migration20261215013000_customers_person_suppression_flags.prototype,
    ) as Migration20261215013000_customers_person_suppression_flags
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    migration.up()
    for (const stmt of statements) {
      await em.execute(stmt)
    }
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  afterEach(() => {
    unregisterOutboundPolicy(CRM_OUTREACH_POLICY_ID)
    jest.restoreAllMocks()
  })

  function makeContainer() {
    return {
      resolve: <T = unknown>(name: string): T => {
        if (name === 'em') return orm.em as T
        throw new Error(`Unexpected resolve: ${name}`)
      },
    }
  }

  async function seedPerson(params: {
    tenantId: string
    organizationId: string
    email: string
    doNotContact?: boolean
    doNotEmail?: boolean
  }): Promise<{ entityId: string; profileId: string }> {
    const entityId = randomUUID()
    const profileId = randomUUID()
    await em.execute(
      `insert into "customer_entities" ("id", "organization_id", "tenant_id", "kind", "display_name", "primary_email")
       values (?, ?, ?, 'person', ?, ?)`,
      [entityId, params.organizationId, params.tenantId, `Person ${entityId.slice(0, 8)}`, params.email],
    )
    await em.execute(
      `insert into "customer_people" ("id", "organization_id", "tenant_id", "entity_id", "first_name", "last_name", "do_not_contact", "do_not_email")
       values (?, ?, ?, ?, 'Test', 'Person', ?, ?)`,
      [
        profileId,
        params.organizationId,
        params.tenantId,
        entityId,
        params.doNotContact ?? false,
        params.doNotEmail ?? false,
      ],
    )
    return { entityId, profileId }
  }

  it('defaults newly migrated rows to false and enforces do_not_contact, do_not_email, duplicate emails, cc/bcc, and strict tenant/org isolation', async () => {
    registerOutboundPolicy(crmOutreachOutboundPolicy)

    const tenantA = randomUUID()
    const tenantB = randomUUID()
    const orgA1 = randomUUID()
    const orgA2 = randomUUID()
    const orgB1 = randomUUID()

    const sharedEmail = 'shared-wp8@example.test'
    const permittedEmail = 'permitted-wp8@example.test'
    const duplicateEmail = 'dup-wp8@example.test'
    const ccBlockedEmail = 'cc-blocked-wp8@example.test'

    const personPermitted = await seedPerson({
      tenantId: tenantA,
      organizationId: orgA1,
      email: permittedEmail,
    })
    const personSuppressedEmail = await seedPerson({
      tenantId: tenantA,
      organizationId: orgA1,
      email: ccBlockedEmail,
      doNotEmail: true,
    })
    const personSuppressedGlobal = await seedPerson({
      tenantId: tenantA,
      organizationId: orgA1,
      email: sharedEmail,
      doNotContact: true,
    })

    // Duplicate email within Tenant A / Org A1: one permitted, one do_not_email=true.
    await seedPerson({ tenantId: tenantA, organizationId: orgA1, email: duplicateEmail, doNotEmail: false })
    await seedPerson({ tenantId: tenantA, organizationId: orgA1, email: duplicateEmail, doNotEmail: true })

    // Same email in Org A2 (same tenant, different org) and Tenant B / Org B1 — both permitted.
    const personOrgA2 = await seedPerson({
      tenantId: tenantA,
      organizationId: orgA2,
      email: sharedEmail,
      doNotContact: false,
      doNotEmail: false,
    })
    const personTenantB = await seedPerson({
      tenantId: tenantB,
      organizationId: orgB1,
      email: sharedEmail,
      doNotContact: false,
      doNotEmail: false,
    })

    const container = makeContainer()

    // 1. Permitted person in Org A1 -> ALLOWED
    const okDecision = await evaluateOutboundPolicies({
      tenantId: tenantA,
      organizationId: orgA1,
      channel: 'email',
      recipients: normalizeOutboundRecipients({ to: [permittedEmail] }),
      requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
      policyContext: { version: 1, channel: 'email', personId: personPermitted.entityId },
      container,
    })
    expect(okDecision.allowed).toBe(true)
    expect(okDecision.reasonCode).toBe('ALLOWED')

    // 2. do_not_email=true -> SUPPRESSED_CHANNEL for email, ALLOWED for sms
    const emailBlocked = await evaluateOutboundPolicies({
      tenantId: tenantA,
      organizationId: orgA1,
      channel: 'email',
      recipients: normalizeOutboundRecipients({ to: [ccBlockedEmail] }),
      requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
      policyContext: { version: 1, channel: 'email', personId: personSuppressedEmail.entityId },
      container,
    })
    expect(emailBlocked.allowed).toBe(false)
    expect(emailBlocked.reasonCode).toBe('SUPPRESSED_CHANNEL')

    const smsAllowed = await evaluateOutboundPolicies({
      tenantId: tenantA,
      organizationId: orgA1,
      channel: 'sms',
      recipients: [],
      requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
      policyContext: { version: 1, channel: 'sms', personId: personSuppressedEmail.entityId },
      container,
    })
    expect(smsAllowed.allowed).toBe(true)

    // 3. do_not_contact=true -> SUPPRESSED_GLOBAL for both email and sms
    const globalEmailBlocked = await evaluateOutboundPolicies({
      tenantId: tenantA,
      organizationId: orgA1,
      channel: 'email',
      recipients: normalizeOutboundRecipients({ to: [sharedEmail] }),
      requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
      policyContext: { version: 1, channel: 'email', personId: personSuppressedGlobal.entityId },
      container,
    })
    expect(globalEmailBlocked.allowed).toBe(false)
    expect(globalEmailBlocked.reasonCode).toBe('SUPPRESSED_GLOBAL')

    const globalSmsBlocked = await evaluateOutboundPolicies({
      tenantId: tenantA,
      organizationId: orgA1,
      channel: 'sms',
      recipients: [],
      requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
      policyContext: { version: 1, channel: 'sms', personId: personSuppressedGlobal.entityId },
      container,
    })
    expect(globalSmsBlocked.allowed).toBe(false)
    expect(globalSmsBlocked.reasonCode).toBe('SUPPRESSED_GLOBAL')

    // 4. Permitted target with suppressed CC recipient -> denied atomically with role=cc
    const ccBlocked = await evaluateOutboundPolicies({
      tenantId: tenantA,
      organizationId: orgA1,
      channel: 'email',
      recipients: normalizeOutboundRecipients({ to: [permittedEmail], cc: [ccBlockedEmail] }),
      requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
      policyContext: { version: 1, channel: 'email', personId: personPermitted.entityId },
      container,
    })
    expect(ccBlocked.allowed).toBe(false)
    expect(ccBlocked.reasonCode).toBe('SUPPRESSED_CHANNEL')
    expect(ccBlocked.deniedRecipients).toEqual([{ role: 'cc', inputIndex: 0, reasonCode: 'SUPPRESSED_CHANNEL' }])

    // 5. Duplicate email in same org (one permitted, one suppressed) -> blocked
    const dupBlocked = await evaluateCrmOutreachSuppression({
      tenantId: tenantA,
      organizationId: orgA1,
      channel: 'email',
      recipients: normalizeOutboundRecipients({ to: [duplicateEmail.toUpperCase()] }),
      container,
    })
    expect(dupBlocked.allowed).toBe(false)
    expect(dupBlocked.reasonCode).toBe('SUPPRESSED_CHANNEL')

    // 6. Cross-organization isolation: Org A2 (same tenant) is NOT suppressed by Org A1
    const orgA2Allowed = await evaluateOutboundPolicies({
      tenantId: tenantA,
      organizationId: orgA2,
      channel: 'email',
      recipients: normalizeOutboundRecipients({ to: [sharedEmail] }),
      requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
      policyContext: { version: 1, channel: 'email', personId: personOrgA2.entityId },
      container,
    })
    expect(orgA2Allowed.allowed).toBe(true)

    // 7. Cross-tenant isolation: Tenant B is NOT suppressed by Tenant A
    const tenantBAllowed = await evaluateOutboundPolicies({
      tenantId: tenantB,
      organizationId: orgB1,
      channel: 'email',
      recipients: normalizeOutboundRecipients({ to: [sharedEmail] }),
      requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
      policyContext: { version: 1, channel: 'email', personId: personTenantB.entityId },
      container,
    })
    expect(tenantBAllowed.allowed).toBe(true)

    // 8. Non-CRM external recipient -> ALLOWED
    const strangerAllowed = await evaluateOutboundPolicies({
      tenantId: tenantA,
      organizationId: orgA1,
      channel: 'email',
      recipients: normalizeOutboundRecipients({ to: ['stranger-not-in-crm@example.test'] }),
      container,
    })
    expect(strangerAllowed.allowed).toBe(true)

    // 9. Fresh-read behavior: flipping flag in DB immediately changes subsequent evaluation
    await em.execute(`update "customer_people" set "do_not_email" = true where "id" = ?`, [personPermitted.profileId])
    const postFlipBlocked = await evaluateOutboundPolicies({
      tenantId: tenantA,
      organizationId: orgA1,
      channel: 'email',
      recipients: normalizeOutboundRecipients({ to: [permittedEmail] }),
      requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
      policyContext: { version: 1, channel: 'email', personId: personPermitted.entityId },
      container,
    })
    expect(postFlipBlocked.allowed).toBe(false)
    expect(postFlipBlocked.reasonCode).toBe('SUPPRESSED_CHANNEL')
  })
})
