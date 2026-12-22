import type { Extension } from '@codemirror/state'

/**
 * Language support is imported on demand so each grammar becomes its own
 * lazily-fetched chunk instead of bloating the shared editor chunk.
 */
export async function loadLanguageExtension(
  extension: string | null,
  name: string,
): Promise<Extension> {
  const ext = (extension ?? '').toLowerCase()
  const lowerName = name.toLowerCase()
  if (lowerName === 'dockerfile') return []
  switch (ext) {
    case 'ts':
    case 'tsx':
    case 'mts':
    case 'cts':
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs': {
      const { javascript } = await import('@codemirror/lang-javascript')
      return javascript({
        typescript: ['ts', 'tsx', 'mts', 'cts'].includes(ext),
        jsx: ['tsx', 'jsx'].includes(ext),
      })
    }
    case 'json':
    case 'jsonc': {
      const { json } = await import('@codemirror/lang-json')
      return json()
    }
    case 'html':
    case 'htm':
    case 'xml':
    case 'svg': {
      const { html } = await import('@codemirror/lang-html')
      return html()
    }
    case 'css':
    case 'scss':
    case 'less': {
      const { css } = await import('@codemirror/lang-css')
      return css()
    }
    case 'rs': {
      const { rust } = await import('@codemirror/lang-rust')
      return rust()
    }
    case 'py': {
      const { python } = await import('@codemirror/lang-python')
      return python()
    }
    case 'md':
    case 'mdx':
    case 'markdown': {
      const { markdown } = await import('@codemirror/lang-markdown')
      return markdown()
    }
    case 'yaml':
    case 'yml': {
      const { yaml } = await import('@codemirror/lang-yaml')
      return yaml()
    }
    default:
      return []
  }
}
