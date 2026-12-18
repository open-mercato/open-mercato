/** @jest-environment node */

import { describe, test, expect } from '@jest/globals'
import { resolveAclDependencyDiagnostics, type FeatureDescriptor } from '@open-mercato/shared/security/aclDependencies'
import { metadata, features as exportedFeatures } from '../index'
import { features } from '../acl'
import { setup } from '../setup'
import { eventsConfig } from '../events'
import { extensions } from '../data/extensions'
import { compareCodeUnits } from '../lib/resolution'
import { collectDataExitDeclarations } from '@open-mercato/shared/modules/data-exit'
import dataExit from '../data-exit'
import fixtureDataExit from '../../access_scope_fixtures/data-exit'

const SPEC_FEATURES = [
  'access_scopes.grants.view',
  'access_scopes.grants.manage',
  'access_scopes.dimensions.view',
  'access_scopes.dimensions.manage',
  'access_scopes.visibility.view',
  'access_scopes.visibility.manage',
  'access_scopes.fields.view',
  'access_scopes.fields.manage',
  'access_scopes.hierarchy.view',
  'access_scopes.hierarchy.manage',
  'access_scopes.record_assignments.manage',
  'access_scopes.record_assignments.reassign',
  'access_scopes.record_shares.view',
  'access_scopes.record_shares.share',
  'access_scopes.record_shares.manage',
  'access_scopes.effective_access.view',
]

const BROAD_GRANT_FEATURES = ['customers.deals.view_all', 'customers.deals.modify_all']

const SPEC_EVENTS = [
  'access_scopes.grant.created',
  'access_scopes.grant.updated',
  'access_scopes.grant.deleted',
  'access_scopes.visibility_policy.updated',
  'access_scopes.field_policy.updated',
  'access_scopes.record_assignment.created',
  'access_scopes.record_assignment.deleted',
  'access_scopes.record_share.created',
  'access_scopes.record_share.updated',
  'access_scopes.record_share.deleted',
  'access_scopes.reporting_line.updated',
  'access_scopes.field.revealed',
]

describe('access_scopes module skeleton', () => {
  test('metadata identifies the module as proprietary', () => {
    expect(metadata.name).toBe('access_scopes')
    expect(metadata.license).toBe('Proprietary')
    expect(exportedFeatures).toBe(features)
  })

  test('declares exactly the spec ACL features and the declared broad grants, all owned by the module', () => {
    expect(features.map((feature) => feature.id).sort(compareCodeUnits)).toEqual([...SPEC_FEATURES, ...BROAD_GRANT_FEATURES].sort(compareCodeUnits))
    expect(features.every((feature) => feature.module === 'access_scopes')).toBe(true)
  })

  test('feature dependencies resolve inside the module', () => {
    const catalog = features as FeatureDescriptor[]
    const diagnostics = resolveAclDependencyDiagnostics(catalog.map((feature) => feature.id), catalog)
    expect(diagnostics.unknownReferences.filter((entry) => entry.feature.startsWith('access_scopes.'))).toEqual([])
  })

  test('admin receives every declared feature and superadmin the wildcard', () => {
    expect(setup.defaultRoleFeatures?.superadmin).toEqual(['access_scopes.*'])
    expect([...(setup.defaultRoleFeatures?.admin ?? [])].sort(compareCodeUnits)).toEqual([...SPEC_FEATURES, ...BROAD_GRANT_FEATURES].sort(compareCodeUnits))
    expect(setup.defaultRoleFeatures?.employee).toEqual(['access_scopes.record_shares.view', 'access_scopes.record_shares.share'])
  })

  test('declares the spec events', () => {
    expect(eventsConfig.events.map((event) => event.id).sort()).toEqual([...SPEC_EVENTS].sort())
  })

  test('links grants to every subject kind by id only', () => {
    expect(extensions.map((extension) => extension.base).sort()).toEqual(['auth:role', 'auth:user'])
    expect(extensions.every((extension) => extension.extension === 'access_scopes:access_scope_grant')).toBe(true)
    expect(extensions.every((extension) => extension.join.extensionKey === 'subject_id')).toBe(true)
  })
})

describe('access scopes data exit', () => {
  test('both modules ship a data-exit declaration that validates against the shared contract', () => {
    const declarations = collectDataExitDeclarations([
      { moduleId: 'access_scopes', declaration: dataExit },
      { moduleId: 'access_scope_fixtures', declaration: fixtureDataExit },
    ])
    expect(declarations.map((entry) => entry.moduleId)).toEqual(['access_scopes', 'access_scope_fixtures'])
  })
})
