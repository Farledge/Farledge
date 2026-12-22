import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { EditorView } from '@codemirror/view'
import { tags as t } from '@lezer/highlight'

/** Calm dark-neutral theme for CodeMirror 6, tuned to the Farledge palette. */
export const farledgeEditorTheme = EditorView.theme(
  {
    '&': {
      height: '100%',
      color: '#d7dae0',
      backgroundColor: 'transparent',
    },
    '.cm-content': {
      caretColor: '#6ea8fe',
      fontFamily: 'var(--font-mono)',
    },
    '.cm-cursor, .cm-dropCursor': {
      borderLeftColor: '#6ea8fe',
    },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':
      {
        backgroundColor: 'rgba(110, 168, 254, 0.24)',
      },
    '.cm-activeLine': {
      backgroundColor: 'rgba(255, 255, 255, 0.028)',
    },
    '.cm-selectionMatch': {
      backgroundColor: 'rgba(110, 168, 254, 0.16)',
    },
    '.cm-gutters': {
      backgroundColor: 'transparent',
      color: '#474d58',
      border: 'none',
      paddingRight: '4px',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'transparent',
      color: '#8b919d',
    },
    '.cm-lineNumbers .cm-gutterElement': {
      padding: '0 10px 0 16px',
      minWidth: '44px',
    },
    '.cm-foldGutter .cm-gutterElement': {
      padding: '0 4px',
    },
    '.cm-matchingBracket, .cm-nonmatchingBracket': {
      backgroundColor: 'rgba(110, 168, 254, 0.2)',
      outline: '1px solid rgba(110, 168, 254, 0.35)',
    },
    '.cm-searchMatch': {
      backgroundColor: 'rgba(230, 180, 80, 0.22)',
      outline: '1px solid rgba(230, 180, 80, 0.35)',
    },
    '.cm-searchMatch.cm-searchMatch-selected': {
      backgroundColor: 'rgba(230, 180, 80, 0.42)',
    },
    '.cm-tooltip': {
      backgroundColor: '#1b1f27',
      border: '1px solid rgba(255, 255, 255, 0.12)',
      borderRadius: '8px',
      color: '#e6e8ec',
    },
    '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
      backgroundColor: 'rgba(110, 168, 254, 0.22)',
      color: '#ffffff',
    },
    '.cm-panels': {
      backgroundColor: '#14171d',
      color: '#e6e8ec',
      borderColor: 'rgba(255, 255, 255, 0.08)',
    },
    '.cm-panels.cm-panels-bottom': {
      borderTop: '1px solid rgba(255, 255, 255, 0.08)',
    },
    '.cm-textfield': {
      backgroundColor: '#0f1115',
      color: '#e6e8ec',
      border: '1px solid rgba(255, 255, 255, 0.12)',
      borderRadius: '5px',
    },
    '.cm-button': {
      backgroundImage: 'none',
      backgroundColor: '#222732',
      color: '#e6e8ec',
      border: '1px solid rgba(255, 255, 255, 0.1)',
      borderRadius: '5px',
      cursor: 'pointer',
    },
    '.cm-foldPlaceholder': {
      backgroundColor: 'rgba(255, 255, 255, 0.07)',
      border: 'none',
      color: '#8b919d',
    },
  },
  { dark: true },
)

const farledgeHighlight = HighlightStyle.define([
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: '#5f6672', fontStyle: 'italic' },
  {
    tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword, t.modifier],
    color: '#98a6ff',
  },
  { tag: [t.string, t.special(t.string), t.regexp, t.character], color: '#a8d08d' },
  { tag: [t.number, t.integer, t.float, t.bool, t.null, t.atom], color: '#e8a87c' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: '#82b4ff' },
  { tag: [t.definition(t.variableName), t.variableName], color: '#d7dae0' },
  { tag: [t.typeName, t.className, t.namespace, t.standard(t.typeName)], color: '#e6c07b' },
  { tag: [t.tagName], color: '#f08a8a' },
  { tag: [t.attributeName, t.propertyName], color: '#c8d0dc' },
  { tag: [t.attributeValue], color: '#a8d08d' },
  { tag: [t.operator, t.punctuation, t.separator, t.bracket], color: '#9aa3b2' },
  { tag: [t.meta, t.annotation, t.processingInstruction], color: '#7f8ea3' },
  { tag: t.heading, color: '#82b4ff', fontWeight: '600' },
  { tag: t.strong, color: '#f1f2f5', fontWeight: '600' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: t.link, color: '#82b4ff', textDecoration: 'underline' },
  { tag: t.url, color: '#82b4ff' },
  { tag: t.quote, color: '#aeb4bf' },
  { tag: t.invalid, color: '#f07178' },
])

export const farledgeEditorExtensions = [farledgeEditorTheme, syntaxHighlighting(farledgeHighlight)]
