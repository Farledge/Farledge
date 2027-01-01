import { useState } from 'react'
import type { Comparison, FileVersion } from '../../core/ipc/checkpoints'
import { formatBytes } from '../../lib/format'
import { buildSvgDataUrl } from '../viewer-image/svgPreview'
import { Pane, VersionNote, type Side } from './Panes'

function sourceOf(version: FileVersion): string | null {
  if (version.type === 'image') return `data:${version.mime};base64,${version.dataBase64}`
  if (version.type === 'text') return buildSvgDataUrl(version.content)
  return null
}

export function ImageCompare({ comparison }: { comparison: Comparison }) {
  return (
    <div className="grid h-full grid-cols-2">
      <ImagePane version={comparison.before} side="before" />
      <ImagePane version={comparison.after} side="after" />
    </div>
  )
}

function ImagePane({ version, side }: { version: FileVersion; side: Side }) {
  const source = sourceOf(version)
  /** Tied to its image, so that a new version starts without the old state. */
  const [loaded, setLoaded] = useState<{ source: string; text: string | null } | null>(null)
  if (source === null) {
    return (
      <Pane side={side}>
        <VersionNote version={version} side={side} />
      </Pane>
    )
  }
  const state = loaded?.source === source ? loaded : null
  const size = 'size' in version ? formatBytes(version.size) : ''
  return (
    <div
      className={`flex h-full min-h-0 min-w-0 flex-col ${
        side === 'before' ? 'border-r border-border' : ''
      }`}
    >
      <div className="checkerboard flex min-h-0 flex-1 items-center justify-center p-6">
        {state?.text === null ? (
          <p className="text-[12.5px] text-muted">This image cannot be displayed.</p>
        ) : (
          <img
            src={source}
            alt={side === 'before' ? 'Version in the checkpoint' : 'Current version'}
            draggable={false}
            onLoad={({ currentTarget: image }) =>
              setLoaded({ source, text: `${image.naturalWidth} × ${image.naturalHeight} px` })
            }
            onError={() => setLoaded({ source, text: null })}
            className="max-h-full max-w-full object-contain select-none"
          />
        )}
      </div>
      <div className="shrink-0 border-t border-border px-4 py-1.5 text-[11px] text-muted tabular-nums">
        {state?.text ? `${state.text} · ${size}` : size}
      </div>
    </div>
  )
}
