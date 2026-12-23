import { useEffect, useMemo, useState } from 'react'
import { ExternalLink, FileWarning, Film, Music } from 'lucide-react'
import type { ViewerProps } from '../../core/services/fileHandlers'
import { buildMediaUrl, openExternal } from '../../core/ipc/fs'
import { formatBytes } from '../../lib/format'
import { FileNotice } from '../shared/FileNotice'
import { AUDIO_EXTENSIONS } from './extensions'
import { formatDuration } from './mediaFormat'

export function MediaViewer({ tab }: ViewerProps) {
  const extension = (tab.extension ?? '').toLowerCase()
  const isAudio = AUDIO_EXTENSIONS.has(extension)
  const formatBadge = (extension || 'media').toUpperCase()
  const src = useMemo(
    () => buildMediaUrl(tab.root, tab.path, tab.externalRevision),
    [tab.root, tab.path, tab.externalRevision],
  )

  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [duration, setDuration] = useState<number | null>(null)
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null)

  useEffect(() => {
    setError(null)
    setActionError(null)
    setDuration(null)
    setDimensions(null)
  }, [src])

  const openWithDefault = () => {
    setActionError(null)
    openExternal(tab.root, tab.path).catch((reason) => {
      setActionError(reason instanceof Error ? reason.message : String(reason))
    })
  }

  const handleMediaError = (element: HTMLMediaElement) => {
    setError(
      element.error?.message ||
        `The system WebView could not decode this ${isAudio ? 'audio' : 'video'} file.`,
    )
  }

  if (error) {
    return (
      <FileNotice
        root={tab.root}
        path={tab.path}
        tone="error"
        icon={<FileWarning size={22} strokeWidth={1.7} />}
        title={isAudio ? 'Could not play this audio file' : 'Could not play this video file'}
        description={`${error} The codec or container may not be supported by the system WebView. Open it with your default app instead.`}
      />
    )
  }

  const openButton = (
    <button
      type="button"
      title="Open with Default App"
      onClick={openWithDefault}
      className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-white/[0.06] px-2.5 py-1 text-[11.5px] font-medium text-text/90 transition-colors hover:bg-white/[0.11]"
    >
      <ExternalLink size={12.5} />
      Open with Default App
    </button>
  )

  if (isAudio) {
    return (
      <div className="flex h-full w-full flex-col bg-app">
        {actionError && (
          <div className="shrink-0 border-b border-border bg-danger/10 px-4 py-1.5 text-[11.5px] text-danger">
            {actionError}
          </div>
        )}
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-6">
          <div className="animate-fade-in w-full max-w-md rounded-2xl border border-border bg-panel/80 p-6 shadow-2xl shadow-black/30">
            <div className="flex items-center gap-4">
              <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-rose-400/10 text-rose-300">
                <Music size={26} strokeWidth={1.6} />
              </div>
              <div className="min-w-0 flex-1">
                <h2 className="truncate text-[14px] font-medium text-text" title={tab.name}>
                  {tab.name}
                </h2>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted">
                  <span className="inline-flex items-center rounded-md bg-rose-400/10 px-1.5 py-0.5 text-[10px] font-medium tracking-wide text-rose-300">
                    {formatBadge}
                  </span>
                  <span className="tabular-nums">{formatBytes(tab.size)}</span>
                  <span className="text-faint">·</span>
                  <span className="tabular-nums">{formatDuration(duration)}</span>
                </div>
              </div>
            </div>

            <audio
              key={src}
              src={src}
              controls
              preload="metadata"
              className="mt-6 w-full"
              onLoadedMetadata={(event) => {
                const element = event.currentTarget
                setDuration(Number.isFinite(element.duration) ? element.duration : null)
              }}
              onError={(event) => handleMediaError(event.currentTarget)}
            />

            <div className="mt-4 flex items-center justify-between gap-3">
              <span
                className="min-w-0 truncate font-mono text-[10.5px] text-faint"
                title={tab.path}
              >
                {tab.relativePath}
              </span>
              {openButton}
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full w-full flex-col bg-app">
      <div className="flex h-10 shrink-0 items-center justify-between gap-4 border-b border-border bg-panel/60 px-4 text-[11.5px] text-muted">
        <div className="flex min-w-0 items-center gap-2.5">
          <Film size={13} className="shrink-0 text-pink-300" />
          <span className="truncate font-mono text-[11.5px] text-text/85" title={tab.path}>
            {tab.relativePath}
          </span>
          <span className="inline-flex shrink-0 items-center rounded-md bg-pink-400/10 px-1.5 py-0.5 text-[10px] font-medium tracking-wide text-pink-300">
            {formatBadge}
          </span>
          <span className="shrink-0 text-faint">·</span>
          <span className="shrink-0 tabular-nums">{formatBytes(tab.size)}</span>
          <span className="shrink-0 text-faint">·</span>
          <span className="shrink-0 tabular-nums">
            {dimensions ? `${dimensions.width} × ${dimensions.height}` : '—'}
          </span>
          <span className="shrink-0 text-faint">·</span>
          <span className="shrink-0 tabular-nums">{formatDuration(duration)}</span>
        </div>
        {openButton}
      </div>

      {actionError && (
        <div className="shrink-0 border-b border-border bg-danger/10 px-4 py-1.5 text-[11.5px] text-danger">
          {actionError}
        </div>
      )}

      <div className="flex min-h-0 flex-1 items-center justify-center bg-black p-4">
        <video
          key={src}
          src={src}
          controls
          preload="metadata"
          className="max-h-full max-w-full rounded-sm bg-black shadow-2xl shadow-black/60"
          onLoadedMetadata={(event) => {
            const element = event.currentTarget
            setDuration(Number.isFinite(element.duration) ? element.duration : null)
            if (element.videoWidth > 0 && element.videoHeight > 0) {
              setDimensions({ width: element.videoWidth, height: element.videoHeight })
            }
          }}
          onError={(event) => handleMediaError(event.currentTarget)}
        />
      </div>
    </div>
  )
}
