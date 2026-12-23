import { describe, expect, it } from 'vitest'
import { formatBytes, languageLabel } from './format'

describe('languageLabel', () => {
  it.each<[string, string]>([
    ['svg', 'SVG'],
    ['tsv', 'TSV'],
    ['jsonl', 'JSON Lines'],
    ['ndjson', 'NDJSON'],
    ['vue', 'Vue'],
    ['svelte', 'Svelte'],
    ['astro', 'Astro'],
    ['kt', 'Kotlin'],
    ['kts', 'Kotlin'],
    ['swift', 'Swift'],
    ['rb', 'Ruby'],
    ['php', 'PHP'],
    ['lua', 'Lua'],
    ['zig', 'Zig'],
    ['cs', 'C#'],
    ['go', 'Go'],
    ['dart', 'Dart'],
    ['scala', 'Scala'],
    ['r', 'R'],
    ['sql', 'SQL'],
    ['graphql', 'GraphQL'],
    ['gql', 'GraphQL'],
    ['ps1', 'PowerShell'],
    ['bat', 'Batch'],
    ['rst', 'reStructuredText'],
    ['tex', 'LaTeX'],
    ['bib', 'BibTeX'],
    ['diff', 'Diff'],
    ['patch', 'Patch'],
    ['tf', 'Terraform'],
    ['hcl', 'HCL'],
    ['prisma', 'Prisma'],
    ['proto', 'Protocol Buffers'],
    ['nix', 'Nix'],
    ['srt', 'SubRip'],
    ['vtt', 'WebVTT'],
  ])('labels .%s as %s', (extension, expected) => {
    expect(languageLabel(extension, `file.${extension}`)).toBe(expected)
  })

  it('handles special and compound filenames', () => {
    expect(languageLabel(null, 'Dockerfile')).toBe('Dockerfile')
    expect(languageLabel('prod', 'Dockerfile.prod')).toBe('Dockerfile')
    expect(languageLabel('dev', 'dockerfile.dev')).toBe('Dockerfile')
    expect(languageLabel('txt', 'CMakeLists.txt')).toBe('CMake')
    expect(languageLabel('txt', 'cmakelists.txt')).toBe('CMake')
    expect(languageLabel(null, '.env')).toBe('Environment')
    expect(languageLabel('local', '.env.local')).toBe('Environment')
    expect(languageLabel(null, '.gitignore')).toBe('Git Config')
    expect(languageLabel(null, '.gitattributes')).toBe('Git Config')
    expect(languageLabel(null, '.gitmodules')).toBe('Git Config')
    expect(languageLabel(null, '.editorconfig')).toBe('EditorConfig')
    expect(languageLabel(null, '.clang-format')).toBe('YAML')
    expect(languageLabel(null, '.clang-tidy')).toBe('YAML')
    expect(languageLabel(null, 'Gemfile')).toBe('Ruby')
    expect(languageLabel(null, 'Rakefile')).toBe('Ruby')
    expect(languageLabel(null, 'Podfile')).toBe('Ruby')
    expect(languageLabel('gradle', 'build.gradle')).toBe('Gradle')
    expect(languageLabel(null, 'settings.gradle')).toBe('Gradle')
    expect(languageLabel('kts', 'build.gradle.kts')).toBe('Kotlin')
    expect(languageLabel(null, 'settings.gradle.kts')).toBe('Kotlin')
    expect(languageLabel('mod', 'go.mod')).toBe('Go Module')
    expect(languageLabel('sum', 'go.sum')).toBe('Go Module')
    expect(languageLabel('lock', 'cargo.lock')).toBe('Cargo Lock')
    expect(languageLabel(null, 'Jenkinsfile')).toBe('Groovy')
    expect(languageLabel(null, 'Makefile')).toBe('Makefile')
    expect(languageLabel(null, 'GNUmakefile')).toBe('Makefile')
  })

  it('matches extensions and filenames case-insensitively', () => {
    expect(languageLabel('TS', 'app.TS')).toBe('TypeScript')
    expect(languageLabel('SVG', 'icon.SVG')).toBe('SVG')
    expect(languageLabel('TXT', 'README.TXT')).toBe('Plain Text')
    expect(languageLabel('txt', 'DOCKERFILE.PROD')).toBe('Dockerfile')
    expect(languageLabel(null, 'CMAKELISTS.TXT')).toBe('CMake')
    expect(languageLabel(null, 'JENKINSFILE')).toBe('Groovy')
  })

  it('falls back for unknown extensions and extensionless names', () => {
    expect(languageLabel('weird', 'file.weird')).toBe('WEIRD')
    expect(languageLabel('UNKNOWN', 'file.UNKNOWN')).toBe('UNKNOWN')
    expect(languageLabel('FoO', 'file.foo')).toBe('FOO')
    expect(languageLabel(null, 'README')).toBe('Plain Text')
    expect(languageLabel('', 'README')).toBe('Plain Text')
  })
})

describe('formatBytes', () => {
  it('returns an em dash for invalid or negative values', () => {
    expect(formatBytes(-1)).toBe('—')
    expect(formatBytes(Number.NaN)).toBe('—')
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('—')
    expect(formatBytes(Number.NEGATIVE_INFINITY)).toBe('—')
  })

  it('formats byte, KB, MB, GB and TB values', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(1)).toBe('1 B')
    expect(formatBytes(1023)).toBe('1023 B')
    expect(formatBytes(1024)).toBe('1 KB')
    expect(formatBytes(1536)).toBe('1.50 KB')
    expect(formatBytes(10 * 1024)).toBe('10 KB')
    expect(formatBytes(100 * 1024)).toBe('100 KB')
    expect(formatBytes(1024 ** 2)).toBe('1 MB')
    expect(formatBytes(1.5 * 1024 ** 2)).toBe('1.50 MB')
    expect(formatBytes(1024 ** 3)).toBe('1 GB')
    expect(formatBytes(1024 ** 4)).toBe('1 TB')
    expect(formatBytes(2.5 * 1024 ** 4)).toBe('2.50 TB')
  })
})
