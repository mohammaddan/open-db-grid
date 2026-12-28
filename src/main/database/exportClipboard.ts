// An export to the clipboard: the same text as the file would have, put there
// in one go when it is complete. Stopped or failed, the clipboard keeps what it had.

import { DatabaseError } from './errors'
import type { WholeFile } from './exportFile'

/** more than this makes the desktop and the program pasted into slow or stuck */
export const CLIPBOARD_LIMIT = 50 * 1024 * 1024

export function openClipboard(put: (text: string) => void, limit = CLIPBOARD_LIMIT): WholeFile {
  let parts: string[] = []
  let bytes = 0
  return {
    async write(text) {
      bytes += Buffer.byteLength(text)
      if (bytes > limit) {
        throw new DatabaseError({
          message: `Too much for the clipboard: the result is larger than ${Math.floor(limit / 1024 / 1024)} MB. Save it to a file instead. The clipboard was not changed.`,
          code: 'ODG_EXPORT_CLIPBOARD'
        })
      }
      parts.push(text)
    },
    async finish(last) {
      last?.()
      put(parts.join(''))
      parts = []
    },
    async discard() {
      parts = []
    }
  }
}
