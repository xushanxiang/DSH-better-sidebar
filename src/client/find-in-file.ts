/**
 * Pure find-in-file matching for the editor's in-file search bar
 * (Ctrl/Cmd+F). Kept module-pure so it unit-tests without a CodeMirror
 * state; TextEditor.tsx feeds it the current document text.
 */
export interface FindMatch {
  from: number
  to: number
}

/** Collect all (non-overlapping) occurrences of `query` in `text`. */
export function collectFindMatches(text: string, query: string, caseSensitive: boolean): FindMatch[] {
  const out: FindMatch[] = []
  if (!query) return out
  const haystack = caseSensitive ? text : text.toLowerCase()
  const needle = caseSensitive ? query : query.toLowerCase()
  let from = 0
  while ((from = haystack.indexOf(needle, from)) !== -1) {
    out.push({ from, to: from + needle.length })
    from += Math.max(needle.length, 1)
  }
  return out
}
