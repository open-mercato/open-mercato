export function readReviewedDocumentVersion(
  headers: Readonly<Record<string, string>>,
  resourceKind: string,
  resourceId: string | null,
): string | null | undefined {
  if (
    !resourceId ||
    headers['x-om-record-lock-resolution'] !== 'accept_mine' ||
    headers['x-om-record-lock-kind'] !== resourceKind ||
    headers['x-om-record-lock-resource-id'] !== resourceId
  ) return undefined
  return headers['x-om-record-lock-reviewed-updated-at'] || null
}
