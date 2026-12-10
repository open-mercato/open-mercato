import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'

export const deployProviders = [
  {
    command: 'railway',
    label: 'Railway',
    handlesHelp: true,
    async run(args: string[]) {
      const { runRailwayDeploy } = await import('./railway/index')
      await runRailwayDeploy(args)
    },
  },
  {
    command: 'vercel',
    label: 'Vercel (preview deployment plan only)',
    handlesHelp: true,
    async run(args: string[]) {
      const { runVercelDeploy } = await import('./vercel/index')
      await runVercelDeploy(args)
    },
  },
] as const

export async function selectDeployProvider(input: Readable = process.stdin, output: Writable = process.stdout): Promise<string | undefined> {
  const prompt = createInterface({ input, output })
  try {
    output.write('Select a deployment provider:\n')
    for (const [index, provider] of deployProviders.entries()) output.write(`  ${index + 1}. ${provider.label}\n`)
    prompt.setPrompt('Enter a provider name or number (q to cancel): ')
    const lines = prompt[Symbol.asyncIterator]()
    prompt.prompt()
    for await (const line of lines) {
      const choice = line.trim().toLowerCase()
      if (choice === 'q' || !choice) break
      const provider = deployProviders.find((item, index) => choice === item.command || choice === String(index + 1))
      if (provider) return provider.command
      prompt.prompt()
    }
    return undefined
  } finally {
    prompt.close()
  }
}
