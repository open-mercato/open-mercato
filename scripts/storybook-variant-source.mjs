import { Project, ts } from 'ts-morph'

const storyProject = new Project({ useInMemoryFileSystem: true })
const storyTemplate = `export const VariantExport: Story = {
    name: variantIdValue,
    render: () => <EntryVariant entry={entry} variantId={variantIdValue}/>,
    parameters: {
        docs: {
            source: { code: entry.variants.find(variant => variant.id === variantIdValue)!.code },
        },
    },
}`

function createVariantIdLiteral(variantId) {
  const encoded = JSON.stringify(variantId).replace(/[<>&\u2028\u2029]/g, (character) => (
    `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`
  ))
  const literalSource = ts.createSourceFile('variant-id.ts', encoded, ts.ScriptTarget.Latest, true)
  return ts.factory.createStringLiteralFromNode(literalSource.statements[0].expression)
}

export function buildVariantStory(variantId) {
  const name = variantId.split(/[^a-zA-Z0-9]/).map(word => word.charAt(0).toUpperCase() + word.slice(1)).join('')
  const variantIdLiteral = createVariantIdLiteral(variantId)
  const story = storyProject.createSourceFile('variant.stories.tsx', storyTemplate)
  try {
    story.transform((traversal) => {
      const node = traversal.currentNode
      if (ts.isIdentifier(node)) {
        if (node.text === 'VariantExport') return traversal.factory.createIdentifier(`Variant${name}`)
        if (node.text === 'variantIdValue') return variantIdLiteral
      }
      return traversal.visitChildren()
    })
    return story.getFullText()
  } finally {
    story.forget()
  }
}
