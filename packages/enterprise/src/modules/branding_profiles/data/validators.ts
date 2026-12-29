import { z } from 'zod'
import { HEX_COLOR_REGEX } from '@open-mercato/shared/lib/branding/brand-style'

export const hexColor = z
  .string()
  .trim()
  .regex(HEX_COLOR_REGEX, 'branding_profiles.errors.hexColor')
  .transform((value) => value.toUpperCase())

export const logoDataUrlSchema = z
  .string()
  .max(350_000, 'branding_profiles.errors.logoPayloadTooLarge')
  .regex(
    /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/,
    'branding_profiles.errors.logoFormat',
  )

export const profileUpsertSchema = z.object({
  productName: z
    .string()
    .trim()
    .max(60, 'branding_profiles.errors.productNameTooLong')
    .nullable()
    .transform((value) => (value && value.length > 0 ? value : null)),
  primaryColor: hexColor.nullable(),
  accentColor: hexColor.nullable(),
  primaryForeground: hexColor.optional(),
  accentForeground: hexColor.optional(),
  logoLight: logoDataUrlSchema.nullable().optional(),
  logoDark: logoDataUrlSchema.nullable().optional(),
  applyToLogin: z.boolean(),
  applyToPortal: z.boolean(),
}).strict()

export type ProfileUpsertInput = z.infer<typeof profileUpsertSchema>

export const logoRouteParamsSchema = z.object({
  tenantId: z.string().uuid(),
  variant: z.enum(['light', 'dark']),
})
