/**
 * Small shell and text helpers shared by the tmux backend, the runner script,
 * and model-facing output rendering.
 * @module tmux-jobs/shell
 */

/**
 * Quote one value for a POSIX shell command.
 * @param {string} value - raw value.
 * @returns {string} a single-quoted shell word.
 */
export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

/**
 * Remove ANSI escape sequences and normalize terminal carriage returns into
 * plain text suitable for a model-facing output tail.
 *
 * tmux's `pipe-pane` records the pane byte stream verbatim, including SGR
 * colors and the carriage returns progress bars use to redraw a line. A log
 * tail is read back through this function so the model sees progress lines
 * once, at their final state, without escape noise.
 * @param {string} text - raw terminal text.
 * @returns {string} normalized text.
 */
export function normalizeTerminal(text) {
  let value = String(text)
  // CSI, OSC, and two-byte ESC sequences. Remove ESC before other controls so
  // the remaining bytes of an interrupted sequence do not look like content.
  value = value
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-_]/g, '')
  value = value.replace(/\r\n/g, '\n')
  value = value.split('\n').map(line => {
    const parts = line.split('\r')
    return parts[parts.length - 1]
  }).join('\n')
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
}

/**
 * Remove tmux's synthetic "Pane is dead (status …)" footer from a capture.
 * It describes the pane, not the command's output, and can appear when a
 * capture is used as a fallback after the command log is unavailable.
 * @param {string} text - captured pane text.
 * @returns {string} the text without the dead-pane footer.
 */
export function stripPaneDeadBanner(text) {
  return String(text)
    .split('\n')
    .filter(line => !/^Pane is dead \(status .*\)$/.test(line))
    .join('\n')
}

/**
 * Drop blank lines at the start and end of rendered output. A newly created
 * pane captures a screen of blank lines before its first output, and a dead
 * pane captures trailing blanks after its last; neither is model-facing content.
 * @param {string} text - normalized terminal text.
 * @returns {string} the text with blank edge lines removed.
 */
export function trimBlankEdges(text) {
  return String(text).replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '')
}

/**
 * Retain the last complete UTF-8 bytes of `text` under `maxBytes`.
 * @param {string} text - normalized text.
 * @param {number} maxBytes - positive byte budget.
 * @returns {{ text: string, truncated: boolean }} the retained tail.
 */
export function tailBytes(text, maxBytes) {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return { text, truncated: false }
  let start = buffer.length - maxBytes
  // Do not begin in the middle of a multi-byte sequence.
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++
  return { text: buffer.subarray(start).toString('utf8'), truncated: true }
}

/**
 * Bound a one-line notice summary like the harness's own context summaries.
 * @param {string} summary - unbounded summary.
 * @returns {string} at most 120 characters.
 */
export function boundSummary(summary) {
  const text = String(summary).replace(/\s+/g, ' ').trim()
  return text.length <= 120 ? text : `${text.slice(0, 119)}…`
}
