import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeTerminal, shellQuote, stripPaneDeadBanner, tailBytes, trimBlankEdges } from '../shell.mjs'

test('normalizeTerminal removes colors and collapses carriage-return progress to its final line', () => {
  const raw = '\u001b[31mred\u001b[0m\r\nprogress 10%\rprogress 20%\nnext\n'
  assert.equal(normalizeTerminal(raw), 'red\nprogress 20%\nnext\n')
})

test('trimBlankEdges removes captured screen blanks but keeps internal blank lines', () => {
  assert.equal(trimBlankEdges('\n\nhello\n\nworld\n\n'), 'hello\n\nworld')
})

test('tailBytes keeps complete UTF-8 sequences', () => {
  const result = tailBytes('abc😀def', 7)
  assert.equal(result.truncated, true)
  assert.equal(result.text, '😀def')
  assert.equal(tailBytes('abc😀def', 5).text, 'def')
})

test('shellQuote quotes single quotes', () => {
  assert.equal(shellQuote("a'b"), "'a'\\''b'")
})

test('stripPaneDeadBanner removes only the synthetic footer', () => {
  const text = 'real output\nPane is dead (status 0, Mon Dec 21 16:14:38 2026)\nmore output\n'
  assert.equal(stripPaneDeadBanner(text), 'real output\nmore output\n')
})
