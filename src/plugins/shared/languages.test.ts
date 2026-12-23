import { describe, expect, it } from 'vitest'
import type { Extension } from '@codemirror/state'
import { loadLanguageExtension } from './languages'

function expectLanguage(extension: Extension): void {
  const hasLanguage = Array.isArray(extension) ? extension.length > 0 : extension != null
  expect(hasLanguage).toBe(true)
}

describe('loadLanguageExtension', () => {
  it('loads official CodeMirror language packages lazily', async () => {
    const cases: Array<[string, string]> = [
      ['go', 'main.go'],
      ['java', 'Main.java'],
      ['cpp', 'main.cpp'],
      ['c', 'main.c'],
      ['h', 'main.h'],
      ['glsl', 'shader.glsl'],
      ['wgsl', 'shader.wgsl'],
      ['php', 'index.php'],
      ['sql', 'query.sql'],
      ['xml', 'doc.xml'],
      ['svg', 'icon.svg'],
      ['plist', 'Info.plist'],
      ['xaml', 'App.xaml'],
      ['sass', 'styles.sass'],
      ['scss', 'styles.scss'],
      ['vue', 'App.vue'],
      ['yaml', 'config.yml'],
      ['toml', 'Cargo.toml'],
      ['html', 'index.html'],
      ['md', 'README.md'],
      ['ts', 'app.ts'],
      ['json', 'package.json'],
      ['css', 'styles.css'],
      ['rs', 'lib.rs'],
      ['py', 'main.py'],
    ]
    for (const [extension, name] of cases) {
      expectLanguage(await loadLanguageExtension(extension, name))
    }
  })

  it('loads legacy stream modes for shell, dotfiles and Dockerfiles', async () => {
    const cases: Array<[string | null, string]> = [
      ['sh', 'run.sh'],
      ['bash', 'run.bash'],
      ['zsh', 'run.zsh'],
      ['fish', 'config.fish'],
      [null, '.env'],
      ['local', '.env.local'],
      [null, '.gitignore'],
      [null, '.gitattributes'],
      [null, '.dockerignore'],
      [null, 'Dockerfile'],
      ['dev', 'Dockerfile.dev'],
      ['ps1', 'build.ps1'],
      ['rb', 'app.rb'],
      [null, 'Gemfile'],
      [null, 'Rakefile'],
      [null, 'Podfile'],
      ['swift', 'main.swift'],
      ['kt', 'Main.kt'],
      ['kts', 'build.gradle.kts'],
      ['cs', 'Program.cs'],
      ['scala', 'Main.scala'],
      ['sc', 'script.sc'],
      ['dart', 'main.dart'],
      ['groovy', 'build.groovy'],
      ['gradle', 'build.gradle'],
      ['lua', 'init.lua'],
      ['ini', 'config.ini'],
      ['conf', 'app.conf'],
      ['cfg', 'app.cfg'],
      ['properties', 'app.properties'],
      [null, '.editorconfig'],
      ['diff', 'change.diff'],
      ['patch', 'change.patch'],
      ['proto', 'service.proto'],
      ['cmake', 'CMakeLists.txt'],
      [null, 'CMakeLists.txt'],
      ['r', 'analysis.r'],
      ['pl', 'script.pl'],
      ['pm', 'Module.pm'],
      ['hs', 'Main.hs'],
      ['clj', 'core.clj'],
      ['cljc', 'shared.cljc'],
      ['edn', 'data.edn'],
      ['tex', 'paper.tex'],
      ['bib', 'refs.bib'],
      ['jl', 'script.jl'],
      ['erl', 'server.erl'],
      ['ml', 'main.ml'],
      ['fs', 'Program.fs'],
      ['vb', 'Module.vb'],
      ['svelte', 'App.svelte'],
      ['astro', 'page.astro'],
      ['ejs', 'page.ejs'],
      ['hbs', 'page.hbs'],
      ['pug', 'page.pug'],
      ['twig', 'page.twig'],
      ['njk', 'page.njk'],
      ['jsonl', 'events.jsonl'],
    ]
    for (const [extension, name] of cases) {
      expectLanguage(await loadLanguageExtension(extension, name))
    }
  })

  it('returns an empty extension for unknown file types', async () => {
    expect(await loadLanguageExtension('unknown', 'file.unknown')).toEqual([])
    expect(await loadLanguageExtension(null, 'plain')).toEqual([])
  })
})
