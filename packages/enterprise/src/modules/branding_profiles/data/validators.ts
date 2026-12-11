import { z } from 'zod'
import { HEX_COLOR_REGEX } from '@open-mercato/shared/lib/branding/brand-style'

export const hexColor = z
  .string()
  .trim()
  .regex(HEX_COLOR_REGEX, 'Expected a 6-digit hex color (#RRGGBB).')
  .transform((value) => value.toUpperCase())

export const logoDataUrlSchema = z
  .string()
  .max(350_000, 'Logo payload exceeds maximum allowed size.')
  .regex(
    /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/,
    'Logo must be a PNG, JPEG, or WebP base64 data URL.',
  )

export const profileUpsertSchema = z.object({
  productName: z
    .string()
    .trim()
    .max(60, 'Product name must be at most 60 characters.')
    .nullable()
    .transform((value) => (value && value.length > 0 ? value : null)),
  primaryColor: hexColor.nullable(),
  accentColor: hexColor.nullable(),
  primaryForeground: hexColor.optional(),
  accentForeground: hexColor.optional(),
  logoLight: z.union([logoDataUrlSchema, z.null()]).optional(),
  logoDark: z.union([logoDataUrlSchema, z.null()]).optional(),
  applyToLogin: z.boolean(),
  applyToPortal: z.boolean(),
}).strict()

export type ProfileUpsertInput = z.infer<typeof profileUpsertSchema>

export const logoRouteParamsSchema = z.object({
  tenantId: z.string().uuid(),
  variant: z.enum(['light', 'dark']),
})
