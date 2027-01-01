import { getFixture } from '../tool-test-fixtures'

describe('tool-test-fixtures mutation non-noop extras', () => {
  it('chooses a non-noop target stage for customers.update_deal_stage', () => {
    const fixture = getFixture('customers.update_deal_stage')
    expect(fixture?.buildExtra).toBeDefined()
    expect(fixture?.buildExtra?.({ id: 'd1', status: 'open' })).toEqual({ toStage: 'won' })
    expect(fixture?.buildExtra?.({ id: 'd2', status: 'OPEN' })).toEqual({ toStage: 'won' })
    expect(fixture?.buildExtra?.({ id: 'd3', status: 'won' })).toEqual({ toStage: 'open' })
    expect(fixture?.buildExtra?.({ id: 'd4', status: 'lost' })).toEqual({ toStage: 'open' })
    expect(fixture?.buildExtra?.({ id: 'd5', status: null })).toEqual({ toStage: 'open' })
  })

  it('chooses a non-noop subtitle for catalog.update_product', () => {
    const fixture = getFixture('catalog.update_product')
    expect(fixture?.buildExtra).toBeDefined()
    expect(fixture?.buildExtra?.({ id: 'p1', subtitle: null })).toEqual({
      subtitle: 'tool-test-runner-noop',
    })
    expect(fixture?.buildExtra?.({ id: 'p2', subtitle: 'tool-test-runner-noop' })).toEqual({
      subtitle: 'tool-test-runner-noop-alt',
    })
  })
})
