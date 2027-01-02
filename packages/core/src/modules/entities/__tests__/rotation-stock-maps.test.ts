/** @jest-environment node */
import { MetadataStorage } from '@mikro-orm/core'
import { isStaleSalesRotationField, resolveAccessLogOrganizationAggregate, rotationMapExclusion } from '../lib/rotation-stock-maps'
import { defaultEncryptionMaps as salesEncryptionMaps } from '../../sales/encryption'
import {
  SalesChannel,
  SalesDocumentAddress,
  SalesNote,
  SalesOrder,
  SalesQuote,
} from '../../sales/data/entities'

describe('rotation-stock-maps', () => {
  it('only adds compatible stock columns proven by live organization maps within the same tenant', () => {
    const auditRule = { tenantId: 'tenant', organizationId: 'organization', column: 'resource_id', hashColumn: null }
    expect(resolveAccessLogOrganizationAggregate([
      auditRule,
      { ...auditRule, tenantId: 'another-tenant', column: 'fields_json' },
      { ...auditRule, organizationId: 'second-organization', column: 'context_json' },
      { ...auditRule, organizationId: 'third-organization', column: 'context_json', hashColumn: 'context_hash' },
      { ...auditRule, column: 'fields_json' },
      { ...auditRule, organizationId: null, column: 'fields_json' },
      { ...auditRule, column: 'actor_user_id' },
    ])).toEqual(new Map([['tenant', ['resource_id']], ['another-tenant', ['fields_json']]]))
    expect(resolveAccessLogOrganizationAggregate([
      auditRule,
      { ...auditRule, tenantId: null, organizationId: null, hashColumn: 'resource_hash' },
    ])).toEqual(new Map())
    expect(resolveAccessLogOrganizationAggregate([
      auditRule,
      { ...auditRule, organizationId: null, column: 'actor_user_id', hashColumn: 'resource_id' },
    ])).toEqual(new Map())
  })

  describe('isStaleSalesRotationField', () => {
    it('flags legacy stale fields on sales:sales_order without hashField', () => {
      expect(isStaleSalesRotationField('sales:sales_order', { field: 'catalog_snapshot' })).toBe(true)
      expect(isStaleSalesRotationField('sales:sales_order', { field: 'promotion_snapshot' })).toBe(true)
      expect(isStaleSalesRotationField('sales:sales_order', { field: 'internal_notes' })).toBe(false)
      expect(isStaleSalesRotationField('sales:sales_order', { field: 'comments' })).toBe(false)
      expect(isStaleSalesRotationField('sales:sales_order', { field: 'promotion_snapshot', hashField: 'promotion_hash' })).toBe(false)
    })

    it('flags legacy stale fields on sales:sales_quote without hashField', () => {
      expect(isStaleSalesRotationField('sales:sales_quote', { field: 'catalog_snapshot' })).toBe(true)
      expect(isStaleSalesRotationField('sales:sales_quote', { field: 'promotion_snapshot' })).toBe(true)
      expect(isStaleSalesRotationField('sales:sales_quote', { field: 'internal_notes' })).toBe(true)
      expect(isStaleSalesRotationField('sales:sales_quote', { field: 'comments' })).toBe(false)
      expect(isStaleSalesRotationField('sales:sales_quote', { field: 'internal_notes', hashField: 'notes_hash' })).toBe(false)
    })

    it('does not flag unrelated entities', () => {
      expect(isStaleSalesRotationField('sales:sales_order_line', { field: 'promotion_snapshot' })).toBe(false)
      expect(isStaleSalesRotationField('customers:customer_entity', { field: 'internal_notes' })).toBe(false)
    })
  })

  describe('rotationMapExclusion', () => {
    it('excludes only vector projection maps and includes customer user sessions in rotation', () => {
      expect(rotationMapExclusion('vector:vector_search', [{ field: 'payload' }, { field: 'links' }], undefined, false)).toBe('vector')
      expect(rotationMapExclusion('vector:vector_search', [{ field: 'custom_field' }], undefined, false)).toBeUndefined()
      expect(rotationMapExclusion('customer_accounts:customer_user_session', [{ field: 'ip_address' }, { field: 'user_agent' }], 'customer_user_sessions', false)).toBeUndefined()
      expect(rotationMapExclusion('customer_accounts:customer_user_session', [{ field: 'ip_address' }, { field: 'user_agent' }], 'customer_user_sessions', true)).toBeUndefined()
    })
  })

  describe('sales defaultEncryptionMaps alignment with entity metadata', () => {
    const entityById: Record<string, new () => unknown> = {
      'sales:sales_order': SalesOrder,
      'sales:sales_quote': SalesQuote,
      'sales:sales_document_address': SalesDocumentAddress,
      'sales:sales_note': SalesNote,
      'sales:sales_channel': SalesChannel,
    }

    it('maps only real columns on every sales entity', () => {
      const allMeta = Object.values(MetadataStorage.getMetadata())
      for (const map of salesEncryptionMaps) {
        const entityClass = entityById[map.entityId]
        expect(entityClass).toBeDefined()
        const meta = allMeta.find((entry) => entry.class === entityClass || entry.className === entityClass.name)
        expect(meta).toBeDefined()
        const columnNames = new Set(
          Object.values(meta!.properties).flatMap((prop) => [
            prop.name,
            ...(prop.fieldName ? [prop.fieldName] : []),
            ...(Array.isArray(prop.fieldNames) ? prop.fieldNames : []),
          ]),
        )
        for (const rule of map.fields) {
          expect(columnNames.has(rule.field)).toBe(true)
        }
      }
    })
  })
})
