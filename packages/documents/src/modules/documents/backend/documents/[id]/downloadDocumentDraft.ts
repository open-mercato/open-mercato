export function downloadDocumentDraft(documentId: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = `draft-${documentId}.txt`
  link.click()
  URL.revokeObjectURL(url)
}
