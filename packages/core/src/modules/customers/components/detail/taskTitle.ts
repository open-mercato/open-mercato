export function resolveTaskTitle(title: string | null | undefined, description: string | null | undefined): string {
  if (title?.trim()) return title
  return (description?.trim().split(/\r?\n/, 1)[0] ?? '').slice(0, 200).replace(/[\uD800-\uDBFF]$/, '').trim()
}
