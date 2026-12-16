import { z } from 'zod'

const presenterSchema = z.object({
  title: z.string(),
  subtitle: z.string().optional(),
  icon: z.string().optional(),
  badge: z.string().optional(),
})
const linksSchema = z.array(z.object({
  href: z.string(),
  label: z.string().optional(),
  icon: z.string().optional(),
  kind: z.enum(['primary', 'secondary']).optional(),
}))

export { presenterSchema, linksSchema }
