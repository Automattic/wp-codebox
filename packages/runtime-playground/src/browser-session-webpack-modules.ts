interface ModuleKey {
  offset: number
  path: string
}

interface WebpackModuleIndex {
  lineStarts: number[]
  keys: ModuleKey[]
  length: number
}

/** Index named webpack module factories without evaluating the script. This is a heuristic, not a JS parser. */
export function indexWebpackModules(source: string): WebpackModuleIndex {
  const keys: ModuleKey[] = []
  const factory = /"((?:\.\/|\.\.\/)[^"\r\n\u2028\u2029]{0,298})"\s*(?:\([^()]*\)\s*\{|:\s*function\s*\(|:\s*\([^()]*\)\s*=>)/g
  for (const match of source.matchAll(factory)) {
    if (match[1].length <= 300) {
      // Copy the substring so the index cannot retain the original bundle in V8.
      keys.push({ offset: match.index, path: Buffer.from(match[1], "utf16le").toString("utf16le") })
    }
  }
  const lineStarts = [0]
  if (keys.length) {
    const newline = /\r\n|[\r\n\u2028\u2029]/g
    while (newline.exec(source)) lineStarts.push(newline.lastIndex)
  }
  return { lineStarts, keys, length: source.length }
}

/** Resolve a zero-based UTF-16 script position to the closest preceding key. */
export function resolveWebpackModule(index: WebpackModuleIndex, line: number, column: number): string | undefined {
  const start = index.lineStarts[line]
  const offset = start + column
  if (start === undefined || column < 0 || offset >= (index.lineStarts[line + 1] ?? index.length)) return undefined
  let low = 0
  let high = index.keys.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (index.keys[mid].offset <= offset) low = mid + 1
    else high = mid
  }
  return index.keys[low - 1]?.path
}
