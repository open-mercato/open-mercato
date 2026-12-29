import { z } from 'zod'
import { buildPasswordSchema } from '@open-mercato/shared/lib/auth/passwordPolicy'
import {
  ONBOARDING_TEXT_UNSAFE_MESSAGE,
  hasControlOrInvisibleChars,
  isSafeOnboardingText,
} from '../lib/email-safe-text'

export const onboardingPasswordSchema = buildPasswordSchema({ maxLength: 120 })

function onboardingTextField(maxLength: number) {
  return z
    .string()
    .refine((value) => !hasControlOrInvisibleChars(value), {
      message: ONBOARDING_TEXT_UNSAFE_MESSAGE,
    })
    .trim()
    .min(1)
    .max(maxLength)
    .refine(isSafeOnboardingText, {
      message: ONBOARDING_TEXT_UNSAFE_MESSAGE,
    })
}

export const onboardingStartSchema = z.object({
  email: z.string().email(),
  firstName: onboardingTextField(120),
  lastName: onboardingTextField(120),
  organizationName: onboardingTextField(240),
  termsAccepted: z.literal(true),
  marketingLabelText: z.string().min(1).max(8192).optional(),
  marketingConsent: z.boolean().optional().default(false),
  locale: z.string().min(2).max(10).optional(),
})

export const onboardingVerifySchema = z.object({
  token: z.string().min(32),
})

export const onboardingVerifyConfirmSchema = z.object({
  token: z.string().min(32),
  firstName: onboardingTextField(120),
  lastName: onboardingTextField(120),
  organizationName: onboardingTextField(240),
  password: onboardingPasswordSchema,
  confirmPassword: onboardingPasswordSchema,
  locale: z.string().min(2).max(10).optional(),
}).superRefine((value, ctx) => {
  if (value.password !== value.confirmPassword) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Passwords must match.',
      path: ['confirmPassword'],
    })
  }
})

export type OnboardingStartInput = z.infer<typeof onboardingStartSchema>
export type OnboardingVerifyInput = z.infer<typeof onboardingVerifySchema>
export type OnboardingVerifyConfirmInput = z.infer<typeof onboardingVerifyConfirmSchema>
