import {
  EUDR_HIGH_RISK_COUNTRIES,
  EUDR_LOW_RISK_COUNTRIES,
  EUDR_RISK_CRITERIA_KEYS,
  getCountryRiskTier,
  suggestCommodityForHsCode,
} from '../reference-data'

describe('getCountryRiskTier', () => {
  it('matches the Commission benchmark in country-name order', () => {
    // https://green-forum.ec.europa.eu/countries-and-partnerships/country-classification-list_en
    const low = [
      'AF AL DZ AD AG AM AU AT AZ BS BH BD BB BE BT BA BN BG BI CV CA CF CL CN KM CG CR HR CU CY CZ',
      'DK DJ DM DO EG EE SZ FJ FI FR GA GE DE GH GR GD GY HU IS IN IR IQ IE IT JM JP JO KZ KE KI KW KG',
      'LA LV LB LS LY LI LT LU MG MV ML MT MH MU FM MC MN ME MA NR NP NL NZ MK NO OM PW PS PG PH PL PT',
      'QA KR MD RO RW KN LC VC WS SM ST SA RS SC SG SK SI SB ZA SS ES LK SR SE CH SY TJ TH TL TG TO TT',
      'TN TR TM TV UA AE GB US UY UZ VU VN YE',
    ].join(' ').split(' ')
    expect([...EUDR_LOW_RISK_COUNTRIES].sort()).toEqual(low.sort())
    expect([...EUDR_HIGH_RISK_COUNTRIES].sort()).toEqual(['BY', 'KP', 'MM', 'RU'])
    expect(getCountryRiskTier('UG')).toBe('standard')
  })

  it('returns high, low, standard, and unknown tiers from normalized country codes', () => {
    expect(getCountryRiskTier('ru')).toBe('high')
    expect(getCountryRiskTier('pl')).toBe('low')
    expect(getCountryRiskTier('BR')).toBe('standard')
    expect(getCountryRiskTier('')).toBe('unknown')
    expect(getCountryRiskTier('POL')).toBe('unknown')
    expect(getCountryRiskTier(null)).toBe('unknown')
    // Implementing Regulation (EU) 2025/1093 list (corroborated 2026-07):
    expect(getCountryRiskTier('NO')).toBe('low')
    expect(getCountryRiskTier('KR')).toBe('low')
    expect(getCountryRiskTier('IL')).toBe('standard')
    expect(getCountryRiskTier('CD')).toBe('standard')
    expect(getCountryRiskTier('CG')).toBe('low')
  })
})

describe('suggestCommodityForHsCode', () => {
  it('only suggests the coffee extract subheading from its effective date', () => {
    const effective = new Date('2027-12-30T00:00:00Z')
    expect(suggestCommodityForHsCode('2101 11 00', new Date(effective.getTime() - 1))).toBeNull()
    expect(suggestCommodityForHsCode('2101 11 00', effective)).toBe('coffee')
    expect(suggestCommodityForHsCode('2101110000', effective)).toBe('coffee')
    for (const code of ['2101', '2101 20', '21011200', '21013000']) {
      expect(suggestCommodityForHsCode(code, effective)).toBeNull()
    }
  })

  it('uses digits-only longest-prefix matching', () => {
    expect(suggestCommodityForHsCode('HS 0901.21')).toBe('coffee')
    expect(suggestCommodityForHsCode('4403 99')).toBe('wood')
    expect(suggestCommodityForHsCode('4011')).toBe('rubber')
  })

  it('returns null when no Annex-I suggestion matches', () => {
    expect(suggestCommodityForHsCode('9999')).toBeNull()
    expect(suggestCommodityForHsCode(null)).toBeNull()
  })
})

describe('EUDR_RISK_CRITERIA_KEYS', () => {
  it('flattens the Art. 10 criteria catalog', () => {
    expect(EUDR_RISK_CRITERIA_KEYS).toContain('deforestation_trend')
    expect(EUDR_RISK_CRITERIA_KEYS).toContain('supplier_transparency')
    expect(new Set(EUDR_RISK_CRITERIA_KEYS).size).toBe(EUDR_RISK_CRITERIA_KEYS.length)
  })
})
