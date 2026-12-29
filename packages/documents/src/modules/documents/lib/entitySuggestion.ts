import { Extension, type Editor, type EditorEvents, type Range } from '@tiptap/core'
import { Suggestion, type SuggestionProps } from '@tiptap/suggestion'
import type { EntityRefAttributes } from './editorConfig'

type EntitySuggestionHandlers = {
  onTrigger: (ctx: { query: string; range: { from: number; to: number } }) => void
  onClose: () => void
}

function notifyTrigger(
  handlers: EntitySuggestionHandlers,
  props: Pick<SuggestionProps<unknown, unknown>, 'query' | 'range'>,
): void {
  handlers.onTrigger({
    query: props.query,
    range: {
      from: props.range.from,
      to: props.range.to,
    },
  })
}

export function createEntitySuggestionExtension(handlers: EntitySuggestionHandlers): Extension {
  return Extension.create({
    name: 'entitySuggestion',
    addProseMirrorPlugins() {
      return [
        Suggestion<unknown, unknown>({
          editor: this.editor,
          char: '@',
          allowSpaces: false,
          startOfLine: false,
          items: () => [],
          command: () => undefined,
          render: () => ({
            onStart: (props) => notifyTrigger(handlers, props),
            onUpdate: (props) => notifyTrigger(handlers, props),
            onExit: () => handlers.onClose(),
          }),
        }),
      ]
    },
  })
}

export function trackEntityInsertion(editor: Editor, suggestion: Range | null) {
  const { from, to } = suggestion ?? editor.state.selection
  const { doc } = editor.state
  if (from < 0 || from > to || to > doc.content.size) return null
  if (suggestion && !/^@[^\s@]*$/.test(doc.textBetween(from, to, '\n', '\n'))) return null
  const original = doc.slice(from, to)
  let start = editor.utils.createMappablePosition(from)
  let end = editor.utils.createMappablePosition(to)
  let removed = false
  const mapRange = ({ transaction, appendedTransactions }: EditorEvents['transaction']) => {
    for (const change of [transaction, ...appendedTransactions]) {
      if (!change.docChanged || removed) continue
      const mapped = editor.utils.getUpdatedPosition(start, change)
      start = mapped.position
      end = editor.utils.getUpdatedPosition(end, change).position
      removed = Boolean(mapped.mapResult?.deleted)
    }
  }
  editor.on('transaction', mapRange)
  return {
    resolve(): Range | null {
      if (removed || editor.isDestroyed || !editor.isEditable) return null
      const range = { from: start.position, to: end.position }
      const current = editor.state.doc
      if (range.from < 0 || range.to < range.from || range.to > current.content.size) return null
      return current.slice(range.from, range.to).eq(original) ? range : null
    },
    dispose: () => editor.off('transaction', mapRange),
  }
}

export function insertEntityRef(editor: Editor, attrs: EntityRefAttributes, range: Range = editor.state.selection): boolean {
  const { selection } = editor.state
  const atTarget = selection.to === range.to && (selection.empty || selection.from === range.from)
  const chain = editor.chain()
  if (atTarget) chain.focus()
  return chain.insertContentAt(range, [
    { type: 'entityRef', attrs },
    { type: 'text', text: ' ' },
  ], { updateSelection: atTarget }).run()
}
