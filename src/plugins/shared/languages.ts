import type { Extension } from '@codemirror/state'
import { StreamLanguage } from '@codemirror/language'

/**
 * Language support is imported on demand so each grammar becomes its own
 * lazily-fetched chunk instead of bloating the shared editor chunk.
 */
type LegacyParser = Parameters<typeof StreamLanguage.define>[0]

function legacy(parser: LegacyParser): Extension {
  return StreamLanguage.define(parser)
}

export async function loadLanguageExtension(
  extension: string | null,
  name: string,
): Promise<Extension> {
  const ext = (extension ?? '').toLowerCase()
  const lowerName = name.toLowerCase()

  // Well-known extensionless / compound file names win over the extension switch.
  if (lowerName === 'dockerfile' || lowerName.startsWith('dockerfile.')) {
    const { dockerFile } = await import('@codemirror/legacy-modes/mode/dockerfile')
    return legacy(dockerFile)
  }
  if (lowerName === 'cmakelists.txt') {
    const { cmake } = await import('@codemirror/legacy-modes/mode/cmake')
    return legacy(cmake)
  }
  if (lowerName === 'gemfile' || lowerName === 'rakefile' || lowerName === 'podfile') {
    const { ruby } = await import('@codemirror/legacy-modes/mode/ruby')
    return legacy(ruby)
  }
  if (lowerName === 'jenkinsfile') {
    const { groovy } = await import('@codemirror/legacy-modes/mode/groovy')
    return legacy(groovy)
  }
  if (
    lowerName === '.env' ||
    lowerName.startsWith('.env.') ||
    lowerName === '.gitignore' ||
    lowerName === '.gitattributes' ||
    lowerName === '.dockerignore'
  ) {
    const { shell } = await import('@codemirror/legacy-modes/mode/shell')
    return legacy(shell)
  }
  if (lowerName === '.editorconfig' || lowerName === '.flake8' || lowerName === '.pylintrc') {
    const { properties } = await import('@codemirror/legacy-modes/mode/properties')
    return legacy(properties)
  }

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
    case 'jsonc':
    case 'json5':
    case 'jsonl':
    case 'ndjson':
    case 'map':
    case 'webmanifest': {
      const { json } = await import('@codemirror/lang-json')
      return json()
    }
    case 'html':
    case 'htm':
    case 'svelte':
    case 'astro': {
      const { html } = await import('@codemirror/lang-html')
      return html()
    }
    case 'xml':
    case 'svg':
    case 'plist':
    case 'csproj':
    case 'fsproj':
    case 'vcxproj':
    case 'xaml': {
      const { xml } = await import('@codemirror/lang-xml')
      return xml()
    }
    case 'css':
    case 'less': {
      const { css } = await import('@codemirror/lang-css')
      return css()
    }
    case 'scss':
    case 'sass': {
      const { sass } = await import('@codemirror/lang-sass')
      return sass({ indented: ext === 'sass' })
    }
    case 'vue': {
      const { vue } = await import('@codemirror/lang-vue')
      return vue()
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
    case 'go': {
      const { go } = await import('@codemirror/lang-go')
      return go()
    }
    case 'java': {
      const { java } = await import('@codemirror/lang-java')
      return java()
    }
    case 'c':
    case 'h':
    case 'cc':
    case 'cpp':
    case 'cxx':
    case 'hpp':
    case 'hh':
    case 'm':
    case 'mm':
    case 'glsl':
    case 'wgsl':
    case 'hlsl':
    case 'vert':
    case 'frag': {
      const { cpp } = await import('@codemirror/lang-cpp')
      return cpp()
    }
    case 'php': {
      const { php } = await import('@codemirror/lang-php')
      return php()
    }
    case 'sql': {
      const { sql } = await import('@codemirror/lang-sql')
      return sql()
    }
    case 'sh':
    case 'bash':
    case 'zsh':
    case 'fish':
    case 'dotenv': {
      const { shell } = await import('@codemirror/legacy-modes/mode/shell')
      return legacy(shell)
    }
    case 'toml': {
      const { toml } = await import('@codemirror/legacy-modes/mode/toml')
      return legacy(toml)
    }
    case 'ps1': {
      const { powerShell } = await import('@codemirror/legacy-modes/mode/powershell')
      return legacy(powerShell)
    }
    case 'rb':
    case 'podspec': {
      const { ruby } = await import('@codemirror/legacy-modes/mode/ruby')
      return legacy(ruby)
    }
    case 'swift': {
      const { swift } = await import('@codemirror/legacy-modes/mode/swift')
      return legacy(swift)
    }
    case 'kt':
    case 'kts': {
      const { kotlin } = await import('@codemirror/legacy-modes/mode/clike')
      return legacy(kotlin)
    }
    case 'cs': {
      const { csharp } = await import('@codemirror/legacy-modes/mode/clike')
      return legacy(csharp)
    }
    case 'scala':
    case 'sc': {
      const { scala } = await import('@codemirror/legacy-modes/mode/clike')
      return legacy(scala)
    }
    case 'dart': {
      const { dart } = await import('@codemirror/legacy-modes/mode/clike')
      return legacy(dart)
    }
    case 'groovy':
    case 'gradle': {
      const { groovy } = await import('@codemirror/legacy-modes/mode/groovy')
      return legacy(groovy)
    }
    case 'lua': {
      const { lua } = await import('@codemirror/legacy-modes/mode/lua')
      return legacy(lua)
    }
    case 'ini':
    case 'conf':
    case 'cfg':
    case 'properties': {
      const { properties } = await import('@codemirror/legacy-modes/mode/properties')
      return legacy(properties)
    }
    case 'diff':
    case 'patch': {
      const { diff } = await import('@codemirror/legacy-modes/mode/diff')
      return legacy(diff)
    }
    case 'proto': {
      const { protobuf } = await import('@codemirror/legacy-modes/mode/protobuf')
      return legacy(protobuf)
    }
    case 'cmake': {
      const { cmake } = await import('@codemirror/legacy-modes/mode/cmake')
      return legacy(cmake)
    }
    case 'r': {
      const { r } = await import('@codemirror/legacy-modes/mode/r')
      return legacy(r)
    }
    case 'pl':
    case 'pm': {
      const { perl } = await import('@codemirror/legacy-modes/mode/perl')
      return legacy(perl)
    }
    case 'hs':
    case 'lhs': {
      const { haskell } = await import('@codemirror/legacy-modes/mode/haskell')
      return legacy(haskell)
    }
    case 'clj':
    case 'cljs':
    case 'cljc':
    case 'edn': {
      const { clojure } = await import('@codemirror/legacy-modes/mode/clojure')
      return legacy(clojure)
    }
    case 'tex':
    case 'bib': {
      const { stex } = await import('@codemirror/legacy-modes/mode/stex')
      return legacy(stex)
    }
    case 'jl': {
      const { julia } = await import('@codemirror/legacy-modes/mode/julia')
      return legacy(julia)
    }
    case 'erl':
    case 'hrl': {
      const { erlang } = await import('@codemirror/legacy-modes/mode/erlang')
      return legacy(erlang)
    }
    case 'ml':
    case 'mli': {
      const { oCaml } = await import('@codemirror/legacy-modes/mode/mllike')
      return legacy(oCaml)
    }
    case 'fs':
    case 'fsx':
    case 'fsi': {
      const { fSharp } = await import('@codemirror/legacy-modes/mode/mllike')
      return legacy(fSharp)
    }
    case 'vb': {
      const { vb } = await import('@codemirror/legacy-modes/mode/vb')
      return legacy(vb)
    }
    case 'wat': {
      const { wast } = await import('@codemirror/legacy-modes/mode/wast')
      return legacy(wast)
    }
    case 'ejs':
    case 'hbs':
    case 'twig':
    case 'njk': {
      const { jinja2 } = await import('@codemirror/legacy-modes/mode/jinja2')
      return legacy(jinja2)
    }
    case 'pug': {
      const { pug } = await import('@codemirror/legacy-modes/mode/pug')
      return legacy(pug)
    }
    default:
      return []
  }
}
