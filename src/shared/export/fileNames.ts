// One file per exported table, named after it. A table may have any name, a
// file may not: what a file system refuses is replaced, and two tables never
// share a file, not even on disks that take Orders and orders for the same.

/** leaves room for "_2.json" and the temporary name within the usual 255 bytes */
const MAX_BYTES = 200
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i

function safeName(name: string): string {
  let out = name
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
    // hidden files, "." and "..", and endings Windows drops
    .replace(/^[.\s]+/, '_')
    .replace(/[.\s]+$/, '_')
  if (RESERVED.test(out)) out += '_'
  const size = new TextEncoder()
  if (size.encode(out).length > MAX_BYTES) {
    let bytes = 0
    let cut = ''
    for (const ch of out) {
      bytes += size.encode(ch).length
      if (bytes > MAX_BYTES) break
      cut += ch
    }
    out = cut
  }
  return out || 'table'
}

/** the file of each table, in the order given */
export function exportFileNames(tables: string[], extension: string): string[] {
  const taken = new Set<string>()
  const same = (n: string): string => n.normalize('NFC').toLowerCase()
  const out: string[] = new Array(tables.length)
  const take = (i: number, name: string): boolean => {
    if (taken.has(same(name))) return false
    taken.add(same(name))
    out[i] = `${name}.${extension}`
    return true
  }
  // tables that can keep their exact name come first: "orders_2" is not given
  // away to a second "Orders"
  const rest = tables.map((_, i) => i).filter((i) => safeName(tables[i]) !== tables[i] || !take(i, tables[i]))
  for (const i of rest) {
    const base = safeName(tables[i])
    for (let n = 1; !take(i, n === 1 ? base : `${base}_${n}`); n++);
  }
  return out
}
