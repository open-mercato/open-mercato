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
    ])
    for (const feature of features) expect(feature.module).toBe(metadata.id)
  })

  it('grants features to superadmin only by default', () => {
    expect(setup.defaultRoleFeatures).toEqual({ superadmin: ['data_exit.*'] })
  })
})
