import { raw } from '@mikro-orm/core'
import { MikroORM } from '@mikro-orm/postgresql'
import {
  Kysely,
  PostgresAdapter,
  PostgresQueryCompiler,
  PostgresIntrospector,
  DummyDriver,
} from 'kysely'
import { inAppVisibleFilter, inAppVisibleSql, isInAppVisible } from '../notificationVisibility'
import { IN_APP_CHANNEL } from '../strategies/in-app-delivery-strategy'
import { Notification } from '../../data/entities'

function createKysely(): Kysely<any> {
  return new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (instance: Kysely<any>) => new PostgresIntrospector(instance),
    },
  })
}

describe('inAppVisibleFilter (MikroORM fragment)', () => {
  it('requires an active notification and a visible channel', () => {
    expect(inAppVisibleFilter()).toEqual({
      $or: [
        { channels: null },
        { channels: { $contains: [IN_APP_CHANNEL] } },
      ],
      $and: [{
        $or: [
          { expiresAt: null },
          { expiresAt: { $gt: raw('CURRENT_TIMESTAMP') } },
        ],
      }],
    })
  })

  it('compiles the expiry comparison as a database timestamp', async () => {
    const orm = await MikroORM.init({ dbName: 'notifications', entities: [Notification], connect: false })
    try {
      const query = orm.em.createQueryBuilder(Notification).select('id').where(inAppVisibleFilter()).getQuery()

      expect(query).toMatch(/"expires_at" is null/i)
      expect(query).toMatch(/"expires_at" > CURRENT_TIMESTAMP/i)
    } finally {
      await orm.close()
    }
  })
})

describe('isInAppVisible (in-memory counterpart)', () => {
  it('treats null/undefined channels as visible (legacy / all-channels)', () => {
    expect(isInAppVisible(null)).toBe(true)
    expect(isInAppVisible(undefined)).toBe(true)
  })

  it('is visible only when the resolved set includes in_app', () => {
    expect(isInAppVisible([IN_APP_CHANNEL, 'email'])).toBe(true)
    expect(isInAppVisible(['push', 'email'])).toBe(false)
    expect(isInAppVisible([])).toBe(false)
  })

  it('hides an expired in-app notification', () => {
    expect(isInAppVisible([IN_APP_CHANNEL], new Date(Date.now() - 1))).toBe(false)
    expect(isInAppVisible([IN_APP_CHANNEL], new Date(Date.now() + 60_000))).toBe(true)
  })
})

describe('inAppVisibleSql (raw Kysely predicate)', () => {
  it('compiles to the same `IS NULL OR @> jsonb` containment MikroORM emits', () => {
    const compiled = inAppVisibleSql().compile(createKysely())

    expect(compiled.sql).toBe('("channels" is null or "channels" @> $1::jsonb) and ("expires_at" is null or "expires_at" > CURRENT_TIMESTAMP)')
    expect(compiled.parameters).toEqual([JSON.stringify([IN_APP_CHANNEL])])
  })

  it('honours a custom, code-controlled column reference', () => {
    const compiled = inAppVisibleSql('n.channels').compile(createKysely())

    expect(compiled.sql).toBe('("n"."channels" is null or "n"."channels" @> $1::jsonb) and ("n"."expires_at" is null or "n"."expires_at" > CURRENT_TIMESTAMP)')
    expect(compiled.parameters).toEqual([JSON.stringify([IN_APP_CHANNEL])])
  })
})
