import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { ThemeProvider } from '../../src/theme'
import { Button } from '../../src/primitives/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../src/primitives/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '../../src/primitives/popover'
import MdxEditorImpl from '../../src/backend/inputs/MdxEditorImpl'

type HarnessConfig = {
  locale: string
  dict: Record<string, string>
}

declare global {
  interface Window {
    __ELEVATED_MD_HARNESS__?: HarnessConfig
  }
}

function Harness() {
  const config = window.__ELEVATED_MD_HARNESS__ ?? { locale: 'en', dict: {} }
  const [popoverOpen, setPopoverOpen] = React.useState(false)
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [markdown, setMarkdown] = React.useState('')
  const [backgroundClicks, setBackgroundClicks] = React.useState(0)

  return (
    <ThemeProvider>
      <I18nProvider locale={config.locale} dict={config.dict}>
        <main className="min-h-screen bg-background p-6 text-foreground">
          <div className="mx-auto flex max-w-2xl flex-col gap-4 rounded-xl border border-border bg-card p-6">
            <h1 className="text-lg font-semibold">Elevated Dialog Markdown Harness</h1>
            <p className="text-sm text-muted-foreground">
              Locale: <span data-testid="locale">{config.locale}</span>
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="button"
                variant="outline"
                onClick={() => setBackgroundClicks((count) => count + 1)}
              >
                Background action
              </Button>
              <output data-testid="bg-clicks">{backgroundClicks}</output>

              <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
                <PopoverTrigger asChild>
                  <Button type="button" variant="outline">
                    Open host popover
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-72 space-y-3" align="start" data-testid="host-popover">
                  <p className="text-sm text-muted-foreground">
                    Host popover rendered at z-popover behind the elevated dialog.
                  </p>
                  <Button type="button" onClick={() => setDialogOpen(true)}>
                    Open elevated dialog
                  </Button>
                </PopoverContent>
              </Popover>
            </div>
            <output data-testid="markdown-output">{markdown}</output>
          </div>

          <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
            <DialogContent elevated size="xl" data-testid="elevated-dialog">
              <DialogHeader>
                <DialogTitle>Elevated Markdown editor</DialogTitle>
                <DialogDescription>
                  Verifies toolbar selects, popovers, nested dialogs, and tooltips inside an elevated dialog.
                </DialogDescription>
              </DialogHeader>
              <MdxEditorImpl
                id="elevated-markdown-field"
                value={markdown}
                onChange={setMarkdown}
              />
              <DialogFooter>
                <DialogClose asChild>
                  <Button type="button" variant="outline">
                    Close dialog
                  </Button>
                </DialogClose>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </main>
      </I18nProvider>
    </ThemeProvider>
  )
}

createRoot(document.getElementById('app')!).render(<Harness />)
