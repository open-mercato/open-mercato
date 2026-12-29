import { z } from 'zod'
import { buildPasswordSchema } from '@open-mercato/shared/lib/auth/passwordPolicy'
import {
  ONBOARDING_TEXT_UNSAFE_MESSAGE,
  hasControlOrInvisibleChars,
  isSafeOnboardingText,
} from '../lib/email-safe-text'

const passwordSchema = buildPasswordSchema({ maxLength: 120 })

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
<<<<<<< HEAD
  firstName: z.string().min(1).max(120),
  lastName: z.string().min(1).max(120),
  organizationName: z.string().min(1).max(240),
  password: passwordSchema,
  confirmPassword: passwordSchema,
=======
  firstName: onboardingTextField(120),
  lastName: onboardingTextField(120),
  organizationName: onboardingTextField(240),
>>>>>>> 7f0daab6c1 (fix(onboarding): prevent anonymous free text and links in outbound onboarding emails (#13976) (#14525))
  termsAccepted: z.literal(true),
  marketingConsent: z.boolean().optional().default(false),
  locale: z.string().min(2).max(10).optional(),
<<<<<<< HEAD
=======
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
>>>>>>> 7f0daab6c1 (fix(onboarding): prevent anonymous free text and links in outbound onboarding emails (#13976) (#14525))
}).superRefine((value, ctx) => {
  if (value.password !== value.confirmPassword) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Passwords must match.',
      path: ['confirmPassword'],
    })
  }
})

export const onboardingVerifySchema = z.object({
  token: z.string().min(32),
})

export type OnboardingStartInput = z.infer<typeof onboardingStartSchema>
export type OnboardingVerifyInput = z.infer<typeof onboardingVerifySchema>
