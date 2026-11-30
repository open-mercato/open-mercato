/** @jest-environment node */
import { metadata } from '../index'

describe('wms module requires (#9216)', () => {
  it('does not hard-require the optional customers and feature_toggles peers', () => {
    expect(metadata.requires).not.toContain('customers')
    expect(metadata.requires).not.toContain('feature_toggles')
  })

  it('runs inventory with Catalog as its only hard business dependency', () => {
    expect(metadata.requires).toEqual(['catalog'])
  })
})
