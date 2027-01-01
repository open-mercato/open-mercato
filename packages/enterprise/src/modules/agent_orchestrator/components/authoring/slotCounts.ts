export const MAX_AUTHORING_TOOLS = 50
export const MAX_AUTHORING_SKILLS = 20

export function countAvailableSelection(
  selectedIds: Iterable<string>,
  availableItems: ReadonlyArray<{ id: string }>,
  max: number,
): { count: number; available: number } {
  const availableIds = new Set(availableItems.map((item) => item.id))
  const selected = new Set(selectedIds)
  return {
    count: Array.from(selected).filter((id) => availableIds.has(id)).length,
    available: Math.min(availableIds.size, max),
  }
}
