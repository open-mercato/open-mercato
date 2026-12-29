export function modelIdCandidates(model: string): string[] {
  const trimmed = model.trim()
  if (!trimmed) return []
  const candidates = new Set<string>([trimmed])
  const segments = trimmed.split('/')
  if (segments.length > 1) candidates.add(segments[segments.length - 1])
  for (const candidate of [...candidates]) {
    const withoutDate = candidate.replace(/-\d{8}$/, '').replace(/-\d{4}-\d{2}-\d{2}$/, '')
    if (withoutDate !== candidate) candidates.add(withoutDate)
  }
  return [...candidates]
}
