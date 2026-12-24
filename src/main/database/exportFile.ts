// A file that appears under its name only when it is complete: written next to
// the target under a temporary name, then renamed. A stopped or failed export
// leaves nothing behind, and a file that was there before stays as it was.

import { randomBytes } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { open, realpath, rename, stat, unlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { DatabaseError } from './errors'

export interface WholeFile {
  write(text: string): Promise<void>
  /** the file is complete: put it in place. `last` can still refuse, right before that */
  finish(last?: () => void): Promise<void>
  /** throw away what was written */
  discard(): Promise<void>
}

/** temporary files of running exports: removed when the app ends in the middle of one */
const unfinished = new Set<string>()
let watching = false

function watchExit(): void {
  if (watching) return
  watching = true
  process.on('exit', () => {
    for (const p of unfinished) {
      try {
        unlinkSync(p)
      } catch {
        // already gone
      }
    }
  })
}

export async function openWholeFile(target: string, openFile: typeof open = open): Promise<WholeFile> {
  try {
    // a link keeps pointing at its file, which gets the new content
    const path = await realpath(target).catch(() => target)
    const old = await stat(path).catch(() => null)
    if (old?.isDirectory()) throw Object.assign(new Error(), { code: 'EISDIR' })
    if (old && !old.isFile()) {
      // a device or pipe can't be replaced: write into it
      const handle = await openFile(path, 'w')
      return wholeFile(handle, target, null, path)
    }
    const temp = join(dirname(path), `.opendbgrid-${randomBytes(6).toString('hex')}.part`)
    watchExit()
    const handle = await openFile(temp, 'wx', old ? old.mode & 0o777 : 0o666)
    unfinished.add(temp)
    // the umask may have taken away what the old file allowed
    if (old) await handle.chmod(old.mode & 0o777).catch(() => undefined)
    return wholeFile(handle, target, temp, path)
  } catch (err) {
    throw fileError(err, target)
  }
}

function wholeFile(handle: FileHandle, target: string, temp: string | null, path: string): WholeFile {
  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    await handle.close()
  }
  return {
    async write(text) {
      try {
        await handle.appendFile(text, 'utf8')
      } catch (err) {
        throw fileError(err, target)
      }
    },
    async finish(last) {
      try {
        // some disks report being full only now
        if (temp) await handle.sync()
        await close()
        last?.()
        if (temp) {
          await rename(temp, path)
          unfinished.delete(temp)
        }
      } catch (err) {
        throw fileError(err, target)
      }
    },
    async discard() {
      await close().catch(() => undefined)
      if (!temp || !unfinished.has(temp)) return
      await unlink(temp).catch(() => undefined)
      unfinished.delete(temp)
    }
  }
}

const REASONS: Record<string, string> = {
  ENOSPC: 'the disk is full',
  EDQUOT: 'your disk quota is used up',
  EACCES: 'you may not write in that folder',
  EPERM: 'you may not write in that folder',
  EROFS: 'that disk is read-only',
  ENOENT: "that folder doesn't exist",
  ENOTDIR: "that folder doesn't exist",
  EISDIR: 'there is a folder with that name'
}

function fileError(err: unknown, target: string): unknown {
  const e = err as NodeJS.ErrnoException
  if (err instanceof DatabaseError || typeof e?.code !== 'string') return err
  return new DatabaseError({
    message: `Could not save ${basename(target)}: ${REASONS[e.code] ?? e.message}. No file was saved.`,
    code: 'ODG_EXPORT_FILE'
  })
}
