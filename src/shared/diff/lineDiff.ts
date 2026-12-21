// Side-by-side line diff for the schema diff's SQL view.

export interface DiffRow {
  kind: 'same' | 'changed' | 'left' | 'right'
  left: string | null
  right: string | null
}

/** beyond this the middle part is shown as replaced, not aligned */
const MAX_CELLS = 4_000_000

export function diffLines(leftText: string, rightText: string): DiffRow[] {
  const a = leftText ? leftText.split('\n') : []
  const b = rightText ? rightText.split('\n') : []
  const rows: DiffRow[] = []
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let end = 0
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  for (let i = 0; i < start; i++) rows.push({ kind: 'same', left: a[i], right: b[i] })

  const x = a.slice(start, a.length - end)
  const y = b.slice(start, b.length - end)
  let gone: string[] = []
  let came: string[] = []
  const flush = (): void => {
    for (let i = 0; i < Math.max(gone.length, came.length); i++) {
      const left = gone[i] ?? null
      const right = came[i] ?? null
      rows.push({ kind: left === null ? 'right' : right === null ? 'left' : 'changed', left, right })
    }
    gone = []
    came = []
  }
  if (x.length * y.length > MAX_CELLS) {
    gone = x
    came = y
  } else {
    // longest common subsequence, from the end
    const w = y.length + 1
    const lcs = new Uint32Array((x.length + 1) * w)
    for (let i = x.length - 1; i >= 0; i--)
      for (let j = y.length - 1; j >= 0; j--)
        lcs[i * w + j] = x[i] === y[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1])
    let i = 0
    let j = 0
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        flush()
        rows.push({ kind: 'same', left: x[i++], right: y[j++] })
      } else if (j >= y.length || (i < x.length && lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) gone.push(x[i++])
      else came.push(y[j++])
    }
  }
  flush()
  for (let i = end; i > 0; i--) rows.push({ kind: 'same', left: a[a.length - i], right: b[b.length - i] })
  return rows
}
