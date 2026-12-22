import { useState } from 'react'
import { ExternalLink, FolderOpen, FileQuestion } from 'lucide-react'
import type { ViewerProps } from '../../core/services/fileHandlers'
import { openExternal, revealInFolder } from '../../core/ipc/fs'
import { formatBytes } from '../../lib/format'

export function FallbackViewer({ tab }: ViewerProps) {
  const [error, setError] = useState<string | null>(null)

  const run = (action: () => Promise<void>) => {
    setError(null)
    action().catch((reason) => setError(reason instanceof Error ? reason.message : String(reason)))
  }

  const rows: Array<[string, string]> = [
    ['Name', tab.name],
    ['Size', formatBytes(tab.size)],
    ['Type', tab.extension ? `.${tab.extension}` : 'Unknown'],
    ['Location', tab.path],
  ]

  return (
    <div className="flex h-full w-full items-center justify-center p-8">
      <div className="animate-fade-in w-full max-w-lg rounded-xl border border-border bg-panel/80 p-7 shadow-xl shadow-black/20">
        <div className="flex items-start gap-4">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-white/[0.05] text-muted">
            <FileQuestion size={21} strokeWidth={1.7} />
          </div>
          <div className="min-w-0">
            <h2 className="truncate text-[15px] font-medium text-text">{tab.name}</h2>
            <p className="mt-0.5 text-[12.5px] text-muted">
              Farledge does not have a built-in viewer for this file yet. You can still open it with
              its default app.
            </p>
          </div>
        </div>

        <dl className="mt-6 grid grid-cols-[88px_minmax(0,1fr)] gap-x-4 gap-y-2.5 border-t border-border pt-5 text-[12px]">
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-faint">{label}</dt>
              <dd className="selectable truncate font-mono text-[11.5px] text-text/85" title={value}>
                {value}
              </dd>
            </div>
          ))}
        </dl>

        <div className="mt-7 flex items-center gap-2">
          <button
            type="button"
            onClick={() => run(() => openExternal(tab.root, tab.path))}
            className="inline-flex items-center gap-1.5 rounded-lg bg-white/[0.08] px-3.5 py-1.5 text-[12.5px] font-medium text-text transition-colors hover:bg-white/[0.12]"
          >
            <ExternalLink size={13} />
            Open with Default App
          </button>
          <button
            type="button"
            onClick={() => run(() => revealInFolder(tab.root, tab.path))}
            className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-[12.5px] text-muted transition-colors hover:bg-white/[0.06] hover:text-text"
          >
            <FolderOpen size={13} />
            Reveal in Folder
          </button>
        </div>
        {error && <p className="mt-3 text-[11.5px] text-danger">{error}</p>}
      </div>
    </div>
  )
}
