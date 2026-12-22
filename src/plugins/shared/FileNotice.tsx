import { useState, type ReactNode } from 'react'
import { ExternalLink, FolderOpen, TriangleAlert } from 'lucide-react'
import { openExternal, revealInFolder } from '../../core/ipc/fs'

interface FileNoticeProps {
  root: string
  path: string
  title: string
  description: string
  icon?: ReactNode
  tone?: 'info' | 'error'
}

/** Friendly info card for binary, oversized, or unreadable files. */
export function FileNotice({
  root,
  path,
  title,
  description,
  icon,
  tone = 'info',
}: FileNoticeProps) {
  const [actionError, setActionError] = useState<string | null>(null)

  const run = (action: () => Promise<void>) => {
    setActionError(null)
    action().catch((error) => setActionError(error instanceof Error ? error.message : String(error)))
  }

  return (
    <div className="flex h-full w-full items-center justify-center p-8">
      <div className="animate-fade-in flex w-full max-w-md flex-col items-center rounded-xl border border-border bg-panel/80 px-8 py-10 text-center shadow-xl shadow-black/20">
        <div
          className={
            tone === 'error'
              ? 'mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-danger/10 text-danger'
              : 'mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-white/[0.05] text-muted'
          }
        >
          {icon ?? <TriangleAlert size={22} strokeWidth={1.7} />}
        </div>
        <h2 className="text-[15px] font-medium text-text">{title}</h2>
        <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted">{description}</p>
        <div className="mt-5 flex items-center gap-2">
          <button
            type="button"
            onClick={() => run(() => openExternal(root, path))}
            className="inline-flex items-center gap-1.5 rounded-lg bg-white/[0.07] px-3 py-1.5 text-[12.5px] font-medium text-text transition-colors hover:bg-white/[0.11]"
          >
            <ExternalLink size={13} />
            Open with Default App
          </button>
          <button
            type="button"
            onClick={() => run(() => revealInFolder(root, path))}
            className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] text-muted transition-colors hover:bg-white/[0.06] hover:text-text"
          >
            <FolderOpen size={13} />
            Reveal in Folder
          </button>
        </div>
        {actionError && <p className="mt-3 text-[11.5px] text-danger">{actionError}</p>}
      </div>
    </div>
  )
}
