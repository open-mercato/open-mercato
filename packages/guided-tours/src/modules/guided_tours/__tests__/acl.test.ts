import { features } from '../acl'
import { features as reexportedFeatures, metadata } from '../index'

describe('guided_tours acl', () => {
  it('declares the guided_tours.view feature owned by the module', () => {
    expect(features).toEqual([
      { id: 'guided_tours.view', title: 'Use guided tours', module: 'guided_tours' },
    ])
  })

  it('scopes every feature id to the module id', () => {
    for (const feature of features) {
      expect(feature.module).toBe(metadata.name)
      expect(feature.id.startsWith(`${metadata.name}.`)).toBe(true)
      expect(feature.title.length).toBeGreaterThan(0)
    }
  })

  it('re-exports the features from the module index', () => {
    expect(reexportedFeatures).toBe(features)
  })
})
