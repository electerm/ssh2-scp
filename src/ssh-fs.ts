import type { Client, ExecOptions } from 'ssh2'
import type {
  SshFsOptions,
  FileInfo,
  Stats,
  IconvDecoder
} from './type.js'
import { quotePosixPath } from './quote-path.js'

export type { SshFsOptions, FileInfo, Stats, IconvDecoder }

export class SshFs {
  private session: Client
  private _chunkSize: number | null = null
  private iconv?: IconvDecoder
  private encoding: string

  async getChunkSize (): Promise<number> {
    return this.detectChunkSize()
  }

  constructor(session: Client, options?: SshFsOptions) {
    this.session = session
    this.iconv = options?.iconv
    this.encoding = options?.encoding || 'utf-8'
  }

  private decodeBuffer (buf: Buffer): string {
    if (this.iconv) {
      return this.iconv.decode(buf, this.encoding)
    }
    return buf.toString()
  }

  private async detectChunkSize (): Promise<number> {
    this._chunkSize = 4 * 1024
    return this._chunkSize
  }

  private getExecOpts (): ExecOptions {
    return {}
  }

  private maskMode (mode: number): number {
    return mode & 0o7777
  }

  private runCmd (cmd: string, timeout = 30000): Promise<string> {
    return new Promise((resolve, reject) => {
      let timeoutId: ReturnType<typeof setTimeout>
      const cleanup = () => {
        if (timeoutId) clearTimeout(timeoutId)
      }
      timeoutId = setTimeout(() => {
        cleanup()
        reject(new Error(`Command timed out: ${cmd}`))
      }, timeout)
      this.session.exec(cmd, (err, stream) => {
        cleanup()
        if (err) {
          reject(err)
        } else {
          let out = Buffer.from('')
          stream.on('end', () => {
            resolve(this.decodeBuffer(out))
          }).on('data', (data: Buffer) => {
            out = Buffer.concat([out, data])
          }).stderr.on('data', (data: Buffer) => {
            reject(this.decodeBuffer(data))
          })
        }
      })
    })
  }

  private rmFolderCmd (remotePath: string) {
    return this.runCmd(`rmdir ${quotePosixPath(remotePath)}`)
  }

  private rmCmd (remotePath: string) {
    return this.runCmd(`rm ${quotePosixPath(remotePath)}`)
  }

  async getHomeDir (): Promise<string> {
    return this.realpath('.')
  }

  async rmdir (remotePath: string): Promise<unknown> {
    try {
      return await this.rmrf(remotePath)
    } catch (err) {
      console.error('rm -rf dir error', err)
      return this.removeDirectoryRecursively(remotePath)
    }
  }

  private async removeDirectoryRecursively (remotePath: string) {
    try {
      const contents = await this.listFiles(remotePath)
      for (const item of contents) {
        if (item.name === '.' || item.name === '..') continue
        const itemPath = `${remotePath}/${item.name}`
        if (item.type === 'd') {
          await this.removeDirectoryRecursively(itemPath)
        } else {
          await this.rmCmd(itemPath)
        }
      }
      await this.rmFolderCmd(remotePath)
    } catch (e) {
      // Directory may not exist, ignore
    }
  }

  rmrf (remotePath: string) {
    return this.runCmd(`rm -rf ${quotePosixPath(remotePath)}`)
  }

  touch (remotePath: string) {
    return this.runCmd(`touch ${quotePosixPath(remotePath)}`)
  }

  cp (from: string, to: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const cmd = `cp -r ${quotePosixPath(from)} ${quotePosixPath(to)}`
      this.session.exec(cmd, this.getExecOpts(), (err) => {
        if (err) reject(err)
        else resolve(1)
      })
    })
  }

  mv (from: string, to: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const cmd = `mv ${quotePosixPath(from)} ${quotePosixPath(to)}`
      this.session.exec(cmd, this.getExecOpts(), (err) => {
        if (err) reject(err)
        else resolve(1)
      })
    })
  }

  runExec (cmd: string): Promise<string> {
    return new Promise((resolve, reject) => {
      this.session.exec(cmd, this.getExecOpts(), (err, stream) => {
        if (err) {
          reject(err)
        } else {
          let out = Buffer.from('')
          stream.on('end', () => {
            resolve(this.decodeBuffer(out))
          }).on('data', (data: Buffer) => {
            out = Buffer.concat([out, data])
          }).stderr.on('data', (data: Buffer) => {
            reject(this.decodeBuffer(data))
          })
        }
      })
    })
  }

  async getFolderSize (folderPath: string): Promise<{ size: string; count: number }> {
    try {
      const output = await this.runCmd(`du -sh ${quotePosixPath(folderPath)}`)
      const size = output.trim().split('\t')[0] || '0'
      return { size, count: 0 }
    } catch {
      return { size: '0', count: 0 }
    }
  }

  private async readListings (remotePath: string, flags: string) {
    const path = quotePosixPath(remotePath)
    // Probe a known operand. Older BusyBox treats -T as a tab width and can
    // list the working directory successfully after consuming the requested path.
    const script = [
      'if [ -n "$LC_ALL" ]; then export LC_CTYPE="$LC_ALL"; unset LC_ALL; fi',
      'export LC_TIME=C TZ=UTC0',
      'if ls -d --full-time / >/dev/null 2>&1; then full=--full-time; ' +
        'elif [ "$(ls -dT / 2>/dev/null)" = / ]; then full=-T; else full=; fi',
      // Only the probed option may expand to zero arguments. Always quote the path.
      `ls -${flags} $full "$1" && printf "\\000" && ls -${flags}u $full "$1"`
    ].join('; ')
    const output = await this.runCmd(`sh -c '${script}' sh ${path}`)
    const [modified, accessed = ''] = output.split('\0')
    return { entries: parseListing(modified), accessed: parseListing(accessed) }
  }

  private async listFiles (remotePath: string): Promise<FileInfo[]> {
    const { entries, accessed } = await this.readListings(remotePath, 'lan')
    const accessTimes = new Map(accessed.map(entry => [entry.name, entry.timestamp]))
    return entries.flatMap(({ permissions, uid, gid, size, name, timestamp }) => {
      const type = permissions[0]
      const accessTime = accessTimes.get(name) ?? NaN
      if (type === 'l') name = name.split(' -> ')[0]
      if (name === '.' || name === '..') return []
      return [{
        type, name, size,
        modifyTime: timestamp,
        accessTime,
        mode: parseModeFromLongname(permissions),
        rights: {
          user: permissions.substring(1, 4),
          group: permissions.substring(4, 7),
          other: permissions.substring(7, 10)
        },
        owner: uid,
        group: gid
      }]
    })
  }

  list (remotePath: string): Promise<FileInfo[]> {
    return this.listFiles(remotePath)
  }

  async mkdir (remotePath: string, options: { mode?: number } = {}) {
    const cmd = options.mode
      ? `mkdir -m ${this.maskMode(options.mode).toString(8)} -p ${quotePosixPath(remotePath)}`
      : `mkdir -p ${quotePosixPath(remotePath)}`
    return this.runCmd(cmd)
  }

  private async readStats (remotePath: string, flags: string): Promise<Stats> {
    const { entries: [entry], accessed: [access] } = await this.readListings(remotePath, flags)
    if (!entry) throw new Error(`Cannot read file metadata: ${remotePath}`)
    const type = entry.permissions[0]
    return {
      size: entry.size,
      mode: parseModeFromLongname(entry.permissions),
      uid: entry.uid,
      gid: entry.gid,
      atime: Math.floor(access?.timestamp / 1000),
      mtime: Math.floor(entry.timestamp / 1000),
      isFile: () => type === '-',
      isDirectory: () => type === 'd',
      isSymbolicLink: () => type === 'l',
      isBlockDevice: () => type === 'b',
      isCharacterDevice: () => type === 'c',
      isFIFO: () => type === 'p',
      isSocket: () => type === 's'
    }
  }

  stat (remotePath: string): Promise<Stats> {
    return this.readStats(remotePath, 'ldnL')
  }

  readlink (remotePath: string) {
    return this.runCmd(`readlink ${quotePosixPath(remotePath)}`).then(output => output.trim())
  }

  realpath (remotePath: string) {
    return this.runCmd(`readlink -f ${quotePosixPath(remotePath)}`).then(output => output.trim())
      .catch(() => this.runCmd(`cd ${quotePosixPath(remotePath)} && pwd`).then(output => output.trim()))
  }

  lstat (remotePath: string): Promise<Stats> {
    return this.readStats(remotePath, 'ldn')
  }

  chmod (remotePath: string, mode: number) {
    return this.runCmd(`chmod ${this.maskMode(mode).toString(8)} ${quotePosixPath(remotePath)}`)
  }

  rename (remotePath: string, remotePathNew: string) {
    return this.runCmd(`mv ${quotePosixPath(remotePath)} ${quotePosixPath(remotePathNew)}`)
  }

  rmFolder (remotePath: string) {
    return this.rmFolderCmd(remotePath)
  }

  rm (remotePath: string) {
    return this.rmCmd(remotePath)
  }

  async readFile (remotePath: string, options?: { chunkSize?: number }): Promise<string> {
    const defaultChunkSize = await this.detectChunkSize()
    const chunkSize = options?.chunkSize ?? defaultChunkSize
    const lsOutput = await this.runCmd(`ls -la ${quotePosixPath(remotePath)}`)
    const parts = lsOutput.trim().split(/\s+/)
    const fileSize = parts.length >= 5 ? parseInt(parts[4], 10) : 0

    if (fileSize <= chunkSize) {
      const output = await this.runCmd(`cat ${quotePosixPath(remotePath)}`)
      return output
    }

    const chunks: string[] = []
    for (let offset = 0; offset < fileSize; offset += chunkSize) {
      try {
        const cmd = `dd if=${quotePosixPath(remotePath)} bs=1K skip=${Math.floor(offset / 1024)} count=${Math.ceil(chunkSize / 1024)} 2>/dev/null`
        const chunkOutput = await this.runCmd(cmd)
        if (chunkOutput) {
          chunks.push(chunkOutput)
        }
      } catch {
        return this.runCmd(`cat ${quotePosixPath(remotePath)}`)
      }
    }

    return chunks.join('')
  }

  async writeFile (remotePath: string, str: string, mode?: number, _options?: { chunkSize?: number }): Promise<void> {
    const defaultChunkSize = await this.detectChunkSize()
    const data = Buffer.from(str)
    const sizeThreshold = defaultChunkSize

    if (data.length <= sizeThreshold) {
      const escapedContent = str.replace(/'/g, "'\\''")
      const cmd = `printf '%s' '${escapedContent}' > ${quotePosixPath(remotePath)}`
      await this.runCmd(cmd)
    } else {
      const tempBase = `/tmp/ssh-fs-${Date.now()}`
      await this.runCmd(`mkdir -p ${quotePosixPath(tempBase)}`)
      try {
        const chunkSize = defaultChunkSize
        for (let i = 0; i < data.length; i += chunkSize) {
          const chunk = data.slice(i, i + chunkSize)
          const chunkFile = `${tempBase}/c${Math.floor(i / chunkSize)}`
          const escapedChunk = chunk.toString('binary').replace(/'/g, "'\\''")
          await this.runCmd(`printf '%s' '${escapedChunk}' > ${quotePosixPath(chunkFile)}`)
        }
        // The glob stays outside the quotes so the shell still expands it.
        await this.runCmd(`cat ${quotePosixPath(tempBase)}/c* > ${quotePosixPath(remotePath)}`)
      } finally {
        await this.runCmd(`rm -rf ${quotePosixPath(tempBase)}`)
      }
    }

    if (mode) {
      await this.runCmd(`chmod ${this.maskMode(mode).toString(8)} ${quotePosixPath(remotePath)}`)
    }
  }
}

function parseListing (output: string) {
  return output.split('\n').flatMap(line => {
    const fields = /^([bcdlps-]\S*)\s+\d+\s+(\S+)\s+(\S+)\s+(\d+(?:,\s*\d+)?|0x[\da-fA-F]+)\s+(.+)$/.exec(line)
    if (!fields) return []
    const [, permissions, uid, gid, size, tail] = fields
    const parsed = parseListingDate(tail)
    if (!parsed) return []
    return [{ permissions, uid: Number(uid), gid: Number(gid), size: parseInt(size), ...parsed }]
  })
}

// Both ls variants run in UTC. Keep filenames separate from their date fields.
function parseListingDate (tail: string) {
  const iso = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)?(?: ([+-]\d{4}))? (.+)$/.exec(tail)
  if (iso) {
    const [, date, time, fraction = '', zone = 'Z', name] = iso
    return { timestamp: Date.parse(date + 'T' + time + fraction.slice(0, 4) + zone), name }
  }
  const bsd = /^(\w{3})\s+(\d+) (\d{2}:\d{2}:\d{2}) (\d{4}) (.+)$/.exec(tail)
  if (bsd) {
    const [, month, day, time, year, name] = bsd
    return { timestamp: Date.parse(`${day} ${month} ${year} ${time} GMT`), name }
  }
  // Minimal ls implementations may omit either the year or the time of day.
  const brief = /^\w{3}\s+\d+\s+(?:\d{2}:\d{2}|\d{4}) (.+)$/.exec(tail)
  return brief ? { timestamp: NaN, name: brief[1] } : undefined
}

export function createSshFs (session: Client, options?: SshFsOptions): SshFs {
  return new SshFs(session, options)
}

export function parseModeFromLongname (longname: string): number {
  if (!longname || longname.length < 10) return 0
  const typeMap: Record<string, number> = {
    '-': 0o100000,
    d: 0o040000,
    l: 0o120000,
    c: 0o020000,
    b: 0o060000,
    p: 0o010000,
    s: 0o140000
  }
  const typeBits = typeMap[longname[0]] || 0o100000
  const permValues = [0o400, 0o200, 0o100, 0o040, 0o020, 0o010, 0o004, 0o002, 0o001]
  let permBits = 0
  for (let i = 0; i < 9; i++) {
    if (longname[i + 1] !== '-') {
      permBits |= permValues[i]
    }
  }
  return typeBits | permBits
}
