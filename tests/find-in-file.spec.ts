import { describe, expect, it } from 'vitest'
import { collectFindMatches } from '../src/client/find-in-file.ts'

describe('find-in-file', () => {
  it('returns no matches for an empty query', () => {
    expect(collectFindMatches('abc', '', false)).toEqual([])
  })

  it('finds case-insensitive matches by default', () => {
    expect(collectFindMatches('Foo foo FOO', 'foo', false)).toEqual([
      { from: 0, to: 3 },
      { from: 4, to: 7 },
      { from: 8, to: 11 },
    ])
  })

  it('respects case sensitivity', () => {
    expect(collectFindMatches('Foo foo', 'foo', true)).toEqual([{ from: 4, to: 7 }])
  })

  it('skips overlapping matches', () => {
    expect(collectFindMatches('aaaa', 'aa', false)).toEqual([
      { from: 0, to: 2 },
      { from: 2, to: 4 },
    ])
  })

  it('returns an empty array when the query is absent', () => {
    expect(collectFindMatches('hello world', 'zzz', false)).toEqual([])
  })
})
