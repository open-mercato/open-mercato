import type { MessageFolder } from './useMessagesInboxBulkActions'

const MESSAGE_LIST_FOLDERS: readonly MessageFolder[] = ['inbox', 'sent', 'drafts', 'scheduled', 'archived', 'all']
const MESSAGES_BASE_PATH = '/backend/messages'
const FOLDER_PARAM = 'folder'

export function parseMessageFolder(value: string | null | undefined): MessageFolder {
  return MESSAGE_LIST_FOLDERS.find((folder) => folder === value) ?? 'inbox'
}

function withFolder(path: string, folder: MessageFolder, currentQuery = ''): string {
  const params = new URLSearchParams(currentQuery)
  if (folder === 'inbox') params.delete(FOLDER_PARAM)
  else params.set(FOLDER_PARAM, folder)
  const query = params.toString()
  return query ? `${path}?${query}` : path
}

export function messageListHref(folder: MessageFolder, currentQuery?: string): string {
  return withFolder(MESSAGES_BASE_PATH, folder, currentQuery)
}

export function messageDetailHref(messageId: string, folder: MessageFolder): string {
  return withFolder(`${MESSAGES_BASE_PATH}/${encodeURIComponent(messageId)}`, folder)
}
