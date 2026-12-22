/**
 * Cross-platform path helpers for the webview.
 *
 * Canonical paths from Rust are authoritative; these helpers keep display,
 * prefix comparisons and joins consistent across POSIX (`/`) and Windows (`\`).
 */

export function stripTrailingSep(path: string): string {
  if (path === '/' || path === '\\') return path
  const stripped = path.replace(/[\\/]+$/, '')
  return stripped || path
}

export function basename(path: string): string {
  const normalized = stripTrailingSep(path)
  const index = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  return index >= 0 ? normalized.slice(index + 1) : normalized
}

export function dirname(path: string): string {
  const normalized = stripTrailingSep(path)
  const index = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  if (index < 0) return ''
  if (index === 0) return normalized[0] ?? '/'
  return normalized.slice(0, index)
}

/** Join a base directory path and a relative path using the base's separator style. */
export function joinPath(base: string, relative: string): string {
  if (!relative) return base
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/'
  const cleanBase = stripTrailingSep(base)
  const cleanRel = relative.replace(/^[\\/]+/, '').replace(/[\\/]+/g, sep)
  if (!cleanRel) return cleanBase
  if (cleanBase === '/' || cleanBase === '\\') return `${cleanBase}${cleanRel}`
  return `${cleanBase}${sep}${cleanRel}`
}

/** True when `candidate` is equal to `root` or strictly inside it. */
export function isPathWithin(candidate: string, root: string): boolean {
  const cleanRoot = stripTrailingSep(root)
  const cleanCandidate = stripTrailingSep(candidate)
  if (cleanCandidate === cleanRoot) return true
  if (cleanRoot === '/' || cleanRoot === '\\') {
    return cleanCandidate.startsWith(cleanRoot)
  }
  const sep = cleanRoot.includes('\\') && !cleanRoot.includes('/') ? '\\' : '/'
  const normalizedRoot = cleanRoot.replace(/[\\/]+/g, sep)
  const normalizedCandidate = cleanCandidate.replace(/[\\/]+/g, sep)
  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}${sep}`)
  )
}
