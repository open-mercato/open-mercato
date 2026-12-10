import {
  EFFECTIVE_ORGANIZATION_HEADER,
  isReadHttpMethod,
  parseEffectiveOrganizationHeader,
} from '../effectiveOrganization'

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000002'

describe('parseEffectiveOrganizationHeader', () => {
  it('returns a valid uuid header value', () => {
    expect(parseEffectiveOrganizationHeader(new Headers({ [EFFECTIVE_ORGANIZATION_HEADER]: ` ${ORGANIZATION_ID} ` })))
      .toBe(ORGANIZATION_ID)
  })

  it.each(['', 'not-a-uuid', '__all__', `${ORGANIZATION_ID},${ORGANIZATION_ID}`])('ignores the invalid value %p', (value) => {
    expect(parseEffectiveOrganizationHeader(new Headers({ [EFFECTIVE_ORGANIZATION_HEADER]: value }))).toBeNull()
  })

  it('returns null without headers', () => {
    expect(parseEffectiveOrganizationHeader(new Headers())).toBeNull()
    expect(parseEffectiveOrganizationHeader(undefined)).toBeNull()
  })
})

describe('isReadHttpMethod', () => {
  it.each([['GET', true], ['head', true], [undefined, true], ['POST', false], ['PUT', false], ['PATCH', false], ['DELETE', false]])(
    'classifies %p as read=%p',
    (method, expected) => {
      expect(isReadHttpMethod(method)).toBe(expected)
    },
  )
})
