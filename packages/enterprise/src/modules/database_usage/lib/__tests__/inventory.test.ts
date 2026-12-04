import type { EntityMetadata } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OrmEntityOwnershipEntry } from '@open-mercato/shared/lib/db/entityOwnership'
import type { Module } from '@open-mercato/shared/modules/registry'
import { buildDatabaseUsageInventory } from '../inventory'
import { DATABASE_USAGE_SHARED_MODULE_ID } from '../types'

function makeModule(id: string, title?: string): Module {
  return {
    id,
    info: { name: id, title },
  } as unknown as Module
}

function makeMeta(params: {
  cls: unknown
  collection: string
  schema?: string
  abstract?: boolean
  virtual?: boolean
  view?: boolean
}): EntityMetadata {
  return {
    class: params.cls,
    collection: params.collection,
    schema: params.schema,
    abstract: params.abstract ?? false,
    virtual: params.virtual ?? false,
    embeddable: false,
    view: params.view ?? false,
  } as unknown as EntityMetadata
}

const mockEm = {
  config: { get: () => 'public' },
} as unknown as EntityManager

describe('buildDatabaseUsageInventory', () => {
  it('attributes enabled package, app override, and custom app entities while excluding disabled modules', () => {
    class AuditAccessLog {}
    class CustomMetric {}
    class DisabledEntity {}
    class AbstractBase {}
    class SummaryView {}

    const modules = [makeModule('audit_logs', 'Audit Logs'), makeModule('custom_reports', 'Custom Reports')]
    const ownership: OrmEntityOwnershipEntry[] = [
      { moduleId: 'audit_logs', exportName: 'AccessLog', entity: AuditAccessLog, source: 'package' },
      { moduleId: 'custom_reports', exportName: 'CustomMetric', entity: CustomMetric, source: 'app' },
      { moduleId: 'disabled_mod', exportName: 'DisabledEntity', entity: DisabledEntity, source: 'package' },
      { moduleId: 'audit_logs', exportName: 'AbstractBase', entity: AbstractBase, source: 'package' },
      { moduleId: 'audit_logs', exportName: 'SummaryView', entity: SummaryView, source: 'package' },
    ]
    const metas = [
      makeMeta({ cls: AuditAccessLog, collection: 'access_logs' }),
      makeMeta({ cls: CustomMetric, collection: 'custom_metrics', schema: 'analytics' }),
      makeMeta({ cls: DisabledEntity, collection: 'disabled_entities' }),
      makeMeta({ cls: AbstractBase, collection: 'abstract_base', abstract: true }),
      makeMeta({ cls: SummaryView, collection: 'summary_view', view: true }),
    ]

    const inv = buildDatabaseUsageInventory({
      em: mockEm,
      modules,
      ownershipEntries: ownership,
      entityMetas: metas,
    })

    expect(inv.relations.map((r) => ({ moduleId: r.moduleId, qualifiedName: r.qualifiedName, source: r.source }))).toEqual([
      { moduleId: 'audit_logs', qualifiedName: 'public.access_logs', source: 'package' },
      { moduleId: 'custom_reports', qualifiedName: 'analytics.custom_metrics', source: 'app' },
    ])
    expect(inv.unsupportedRelationCount).toBe(2)
    expect(inv.ambiguousOwnershipCount).toBe(0)
    expect(inv.rollingOwnershipFallback).toBe(false)
  })

  it('keeps distinct schemas with the same table name separate and deduplicates aliases within one module', () => {
    class PublicEvent {}
    class ArchiveEvent {}
    class BaseDoc {}
    class SpecialDoc {}

    const modules = [makeModule('events', 'Events'), makeModule('docs', 'Documents')]
    const ownership: OrmEntityOwnershipEntry[] = [
      { moduleId: 'events', exportName: 'PublicEvent', entity: PublicEvent, source: 'package' },
      { moduleId: 'events', exportName: 'ArchiveEvent', entity: ArchiveEvent, source: 'package' },
      { moduleId: 'docs', exportName: 'BaseDoc', entity: BaseDoc, source: 'package' },
      { moduleId: 'docs', exportName: 'SpecialDoc', entity: SpecialDoc, source: 'package' },
    ]
    const metas = [
      makeMeta({ cls: PublicEvent, collection: 'events', schema: 'public' }),
      makeMeta({ cls: ArchiveEvent, collection: 'events', schema: 'archive' }),
      makeMeta({ cls: BaseDoc, collection: 'documents' }),
      makeMeta({ cls: SpecialDoc, collection: 'documents' }),
    ]

    const inv = buildDatabaseUsageInventory({
      em: mockEm,
      modules,
      ownershipEntries: ownership,
      entityMetas: metas,
    })

    expect(inv.relations).toHaveLength(3)
    const docEntry = inv.relations.find((r) => r.tableName === 'documents')
    expect(docEntry?.moduleId).toBe('docs')
    expect(docEntry?.aliases).toEqual(['SpecialDoc'])
    expect(inv.relations.filter((r) => r.tableName === 'events').map((r) => r.qualifiedName).sort()).toEqual([
      'archive.events',
      'public.events',
    ])
  })

  it('allocates conflicting multi-module ownership once under Shared / unattributed and retains both claims', () => {
    class OrderA {}
    class OrderB {}

    const modules = [makeModule('sales', 'Sales'), makeModule('billing', 'Billing')]
    const ownership: OrmEntityOwnershipEntry[] = [
      { moduleId: 'sales', exportName: 'Order', entity: OrderA, source: 'package' },
      { moduleId: 'billing', exportName: 'InvoiceOrder', entity: OrderB, source: 'app' },
    ]
    const metas = [
      makeMeta({ cls: OrderA, collection: 'shared_orders' }),
      makeMeta({ cls: OrderB, collection: 'shared_orders' }),
    ]

    const inv = buildDatabaseUsageInventory({
      em: mockEm,
      modules,
      ownershipEntries: ownership,
      entityMetas: metas,
    })

    expect(inv.relations).toHaveLength(1)
    expect(inv.relations[0].moduleId).toBe(DATABASE_USAGE_SHARED_MODULE_ID)
    expect(inv.relations[0].moduleLabel).toBe('Shared / unattributed')
    expect(inv.relations[0].ownerClaims).toEqual(['billing', 'sales'])
    expect(inv.relations[0].source).toBe('mixed')
    expect(inv.ambiguousOwnershipCount).toBe(1)
  })

  it('falls back to entityName provenance and flags rolling mismatch when ownership inventory is absent', () => {
    class VerifiedEntity {
      static entityName = 'orders.VerifiedEntity'
    }
    class CustomNamedEntity {
      static entityName = 'NoModulePrefix'
    }

    const inv = buildDatabaseUsageInventory({
      em: mockEm,
      modules: [makeModule('orders', 'Orders')],
      ownershipEntries: null,
      entityMetas: [
        makeMeta({ cls: VerifiedEntity, collection: 'orders' }),
        makeMeta({ cls: CustomNamedEntity, collection: 'custom_named' }),
      ],
    })

    expect(inv.relations).toHaveLength(1)
    expect(inv.relations[0].moduleId).toBe('orders')
    expect(inv.relations[0].source).toBe('inferred')
    expect(inv.rollingOwnershipFallback).toBe(true)
  })

  it('matches entities across distinct Turbopack/RSC chunk class copies via generated entityName without falling back', () => {
    class AccessLogApiChunk {
      static entityName = 'audit_logs.AccessLog'
    }
    class AccessLogRscChunk {
      static entityName = 'audit_logs.AccessLog'
    }
    class SharedApiChunk {
      static entityName = 'sales.SharedOrder'
    }
    class SharedRscChunk {
      static entityName = 'sales.SharedOrder'
    }
    class DisabledApiChunk {
      static entityName = 'disabled_mod.Hidden'
    }
    class DisabledRscChunk {
      static entityName = 'disabled_mod.Hidden'
    }

    const inv = buildDatabaseUsageInventory({
      em: mockEm,
      modules: [
        makeModule('audit_logs', 'Audit Logs'),
        makeModule('sales', 'Sales'),
        makeModule('billing', 'Billing'),
      ],
      // Ownership was re-registered by the RSC chunk while MikroORM metadata retains API chunk constructors
      ownershipEntries: [
        { moduleId: 'audit_logs', exportName: 'AccessLog', entity: AccessLogRscChunk, source: 'package' },
        { moduleId: 'sales', exportName: 'SharedOrder', entity: SharedRscChunk, source: 'package' },
        { moduleId: 'billing', exportName: 'SharedOrder', entity: SharedRscChunk, source: 'app' },
        { moduleId: 'disabled_mod', exportName: 'Hidden', entity: DisabledRscChunk, source: 'package' },
      ],
      entityMetas: [
        makeMeta({ cls: AccessLogApiChunk, collection: 'access_logs' }),
        makeMeta({ cls: SharedApiChunk, collection: 'shared_orders' }),
        makeMeta({ cls: DisabledApiChunk, collection: 'hidden_rows' }),
      ],
    })

    expect(inv.rollingOwnershipFallback).toBe(false)
    expect(inv.relations).toHaveLength(2)
    const accessLog = inv.relations.find((r) => r.tableName === 'access_logs')
    expect(accessLog?.moduleId).toBe('audit_logs')
    expect(accessLog?.source).toBe('package')

    const shared = inv.relations.find((r) => r.tableName === 'shared_orders')
    expect(shared?.moduleId).toBe(DATABASE_USAGE_SHARED_MODULE_ID)
    expect(shared?.ownerClaims).toEqual(['billing', 'sales'])
    expect(shared?.source).toBe('mixed')
  })
})
