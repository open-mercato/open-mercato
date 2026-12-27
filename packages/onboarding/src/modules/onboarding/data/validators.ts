import { z } from 'zod'
import { buildPasswordSchema } from '@open-mercato/shared/lib/auth/passwordPolicy'

export const onboardingPasswordSchema = buildPasswordSchema({ maxLength: 120 })

export const onboardingStartSchema = z.object({
  email: z.string().email(),
  firstName: z.string().min(1).max(120),
  lastName: z.string().min(1).max(120),
  organizationName: z.string().min(1).max(240),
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
  firstName: z.string().trim().min(1).max(120),
  lastName: z.string().trim().min(1).max(120),
  organizationName: z.string().trim().min(1).max(240),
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
