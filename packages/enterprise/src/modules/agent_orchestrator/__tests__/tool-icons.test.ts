import { CloudSun, Eye, List, Search, Wrench } from 'lucide-react'
import { splitToolName, toolIconFor } from '../components/toolIcons'

describe('tool icons', () => {
  it('splits module and action on dots and double underscores', () => {
    expect(splitToolName('claims_demo.get_claim')).toEqual({ module: 'claims_demo', action: 'get_claim' })
    expect(splitToolName('catalog__get_product')).toEqual({ module: 'catalog', action: 'get_product' })
    expect(splitToolName('search')).toEqual({ module: null, action: 'search' })
  })

  it('picks an icon from the action verb', () => {
    expect(toolIconFor('claims_demo.get_claim')).toBe(Eye)
    expect(toolIconFor('claims_demo.list_claims_for_lot')).toBe(List)
    expect(toolIconFor('claims_demo.find_customer')).toBe(Search)
    expect(toolIconFor('claims_demo.get_weather')).toBe(CloudSun)
    expect(toolIconFor('claims_demo.frobnicate')).toBe(Wrench)
  })
})
