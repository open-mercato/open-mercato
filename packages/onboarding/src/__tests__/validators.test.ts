import {
  onboardingStartSchema,
  onboardingVerifyConfirmSchema,
  onboardingVerifySchema,
} from '../modules/onboarding/data/validators'

function makeValidStartPayload(overrides: Record<string, unknown> = {}) {
  return {
    email: 'user@example.com',
    firstName: 'Jane',
    lastName: 'Doe',
    organizationName: 'Acme Corp',
<<<<<<< HEAD
    password: 'Secret1!',
    confirmPassword: 'Secret1!',
=======
>>>>>>> a7b03e28e8 (fix(onboarding): set password and confirm details on email verification (#13918) (#14251))
    termsAccepted: true as const,
    ...overrides,
  }
}

function makeValidVerifyConfirmPayload(overrides: Record<string, unknown> = {}) {
  return {
    token: 'a'.repeat(64),
    firstName: 'Jane',
    lastName: 'Doe',
    organizationName: 'Acme Corp',
    password: 'OnboardingTest1!',
    confirmPassword: 'OnboardingTest1!',
    ...overrides,
  }
}

describe('onboardingStartSchema', () => {
  it('accepts a valid onboarding payload without password fields', () => {
    const result = onboardingStartSchema.safeParse(makeValidStartPayload())
    expect(result.success).toBe(true)
  })

  it('strips legacy password fields supplied during signup', () => {
    const result = onboardingStartSchema.safeParse(
      makeValidStartPayload({ password: 'StrangerPassword1!', confirmPassword: 'StrangerPassword1!' }),
    )
    expect(result.success).toBe(true)
    if (result.success) {
      expect('password' in result.data).toBe(false)
      expect('confirmPassword' in result.data).toBe(false)
    }
  })

  it('defaults marketingConsent to false when omitted', () => {
    const result = onboardingStartSchema.safeParse(makeValidStartPayload())
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.marketingConsent).toBe(false)
    }
  })

  it('rejects an invalid email', () => {
    const result = onboardingStartSchema.safeParse(makeValidStartPayload({ email: 'not-an-email' }))
    expect(result.success).toBe(false)
  })

<<<<<<< HEAD
  it('rejects mismatching passwords', () => {
    const result = onboardingStartSchema.safeParse(
      makeValidStartPayload({ password: 'Secret1!', confirmPassword: 'Different1!' }),
    )
    expect(result.success).toBe(false)
  })

=======
>>>>>>> a7b03e28e8 (fix(onboarding): set password and confirm details on email verification (#13918) (#14251))
  it('rejects when termsAccepted is false', () => {
    const result = onboardingStartSchema.safeParse(makeValidStartPayload({ termsAccepted: false }))
    expect(result.success).toBe(false)
  })
})

describe('onboardingVerifySchema', () => {
  it('accepts a valid token of 32+ characters', () => {
    const token = 'a'.repeat(64)
    const result = onboardingVerifySchema.safeParse({ token })
    expect(result.success).toBe(true)
  })

  it('rejects a token shorter than 32 characters', () => {
    const token = 'c'.repeat(31)
    const result = onboardingVerifySchema.safeParse({ token })
    expect(result.success).toBe(false)
  })

  it('rejects a missing token', () => {
    const result = onboardingVerifySchema.safeParse({})
    expect(result.success).toBe(false)
  })
})

describe('onboardingVerifyConfirmSchema', () => {
  it('accepts a valid verify confirmation payload and trims profile fields', () => {
    const result = onboardingVerifyConfirmSchema.safeParse(makeValidVerifyConfirmPayload({
      firstName: '  Jane  ',
      lastName: '  Doe  ',
      organizationName: '  Acme Corp  ',
    }))
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.firstName).toBe('Jane')
      expect(result.data.lastName).toBe('Doe')
      expect(result.data.organizationName).toBe('Acme Corp')
    }
  })

  it('rejects mismatching passwords', () => {
    const result = onboardingVerifyConfirmSchema.safeParse(
      makeValidVerifyConfirmPayload({ password: 'OnboardingTest1!', confirmPassword: 'DifferentTest1!' }),
    )
    expect(result.success).toBe(false)
  })

  it('rejects whitespace-only names or organization name', () => {
    for (const field of ['firstName', 'lastName', 'organizationName'] as const) {
      const result = onboardingVerifyConfirmSchema.safeParse(makeValidVerifyConfirmPayload({ [field]: '   ' }))
      expect(result.success).toBe(false)
    }
  })

  it('rejects a token shorter than 32 characters', () => {
    const result = onboardingVerifyConfirmSchema.safeParse(makeValidVerifyConfirmPayload({ token: 'short' }))
    expect(result.success).toBe(false)
  })
})
