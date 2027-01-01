import {
  isValidElement,
  memo,
  useMemo,
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
} from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import { openExternalUrl } from '../../core/ipc/fs'
import { MermaidBlock } from './MermaidBlock'

export type RehypePlugins = NonNullable<ComponentProps<typeof ReactMarkdown>['rehypePlugins']>

const MERMAID_LANG_RE = /(?:^|\s)language-mermaid(?:\s|$)/

function extractMermaidCode(children: ReactNode): string | null {
  if (!isValidElement<{ className?: string; children?: ReactNode }>(children)) {
    return null
  }
  const className = children.props.className ?? ''
  if (!MERMAID_LANG_RE.test(className)) return null
  const raw = children.props.children
  if (typeof raw === 'string') return raw.replace(/\n$/, '')
  if (Array.isArray(raw) && raw.every((part) => typeof part === 'string')) {
    return raw.join('').replace(/\n$/, '')
  }
  return null
}

interface MarkdownContentProps {
  /** Without frontmatter. */
  body: string
  /** Run before formulas are rendered. Keep the array stable between renders. */
  rehypePlugins: RehypePlugins
  /** Follow a link to a heading. Keep it stable between renders. */
  onAnchor?: (id: string) => void
}

/** Renders Markdown with formulas and diagrams. */
export const MarkdownContent = memo(function MarkdownContent({
  body,
  rehypePlugins,
  onAnchor,
}: MarkdownContentProps) {
  const components = useMemo<Components>(
    () => ({
      a({ href, children }) {
        const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
          event.preventDefault()
          if (!href) return
          if (href.startsWith('#')) {
            let decoded = href.slice(1)
            try {
              decoded = decodeURIComponent(decoded)
            } catch {
              // keep raw fragment if malformed percent encoding
            }
            onAnchor?.(decoded)
            return
          }
          if (/^(https?:|mailto:)/i.test(href)) {
            void openExternalUrl(href).catch((reason) => console.error(reason))
          }
        }
        return (
          <a href={href} onClick={handleClick} title={href}>
            {children}
          </a>
        )
      },
      pre({ children }) {
        const mermaidCode = extractMermaidCode(children)
        if (mermaidCode !== null) {
          return <MermaidBlock code={mermaidCode} />
        }
        return <pre>{children}</pre>
      },
    }),
    [onAnchor],
  )
  const plugins = useMemo<RehypePlugins>(
    () => [
      ...rehypePlugins,
      [rehypeKatex, { throwOnError: false, strict: false, errorColor: '#f07178' }],
    ],
    [rehypePlugins],
  )
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkMath]}
      rehypePlugins={plugins}
      components={components}
    >
      {body}
    </ReactMarkdown>
  )
})
