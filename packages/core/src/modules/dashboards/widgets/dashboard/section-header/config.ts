export type SectionHeaderSettings = {
  title: string
  description: string
}

export const DEFAULT_SETTINGS: SectionHeaderSettings = {
  title: '',
  description: '',
}

export function hydrateSettings(raw: unknown): SectionHeaderSettings {
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_SETTINGS }
  const record = raw as Record<string, unknown>
  return {
    title: typeof record.title === 'string' ? record.title : DEFAULT_SETTINGS.title,
    description: typeof record.description === 'string' ? record.description : DEFAULT_SETTINGS.description,
  }
}
