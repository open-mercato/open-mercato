import { features } from '../acl'
import { setup } from '../setup'
import { metadata } from '../index'

describe('data_exit ACL and setup', () => {
  it('declares the spec feature ids under the module namespace', () => {
    expect(features.map((feature) => feature.id)).toEqual([
      'data_exit.view',
      'data_exit.export_organization',
      'data_exit.export_tenant',
      'data_exit.export_plain',
      'data_exit.download',
      'data_exit.subject_export',
      'data_exit.subject_anonymize',
      'data_exit.subject_delete',
      'data_exit.subject_erasure_approve',
    ])
    for (const feature of features) expect(feature.module).toBe(metadata.id)
    for (const id of [
      'data_exit.subject_anonymize',
      'data_exit.subject_delete',
      'data_exit.subject_erasure_approve',
    ]) {
      const feature = features.find((entry) => entry.id === id)
      expect(feature?.dependsOn).toEqual(['data_exit.view'])
    }
  })

  it('grants features to superadmin only by default', () => {
    expect(setup.defaultRoleFeatures).toEqual({ superadmin: ['data_exit.*'] })
  })
})
