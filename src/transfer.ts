import type { Client, ClientChannel } from 'ssh2'
import * as fs from 'fs'
import * as path from 'path'
import { Readable, Transform } from 'stream'
import { pipeline } from 'stream/promises'
import type { SshFs } from './ssh-fs.js'
import { quotePosixPath } from './quote-path.js'
import type {
  TransferType,
  TransferOptions,
  TransferState
} from './type.js'

export type { TransferType, TransferOptions, TransferState }

/**
 * Single file transfer over an exec channel, no SFTP required.
 *
 * Both directions are fully streamed — the file never has to fit in memory,
 * so there is no size limit (the old `fs.readFileSync` upload path capped at
 * 2 GiB because of Node's `ERR_FS_FILE_TOO_LARGE`).
 */
export class Transfer {
  private session: Client
  private options: TransferOptions
  private chunkSize: number
  private state: TransferState
  private aborted = false
  private sshFs: SshFs
  private pauseTarget: (NodeJS.ReadableStream & { destroy?: (error?: Error) => void }) | null = null
  private activeChannel: ClientChannel | null = null

  constructor (sshFs: SshFs, options: TransferOptions) {
    this.sshFs = sshFs
    this.session = (sshFs as any).session
    this.options = options
    this.chunkSize = options.chunkSize || 4096
    this.state = {
      transferred: 0,
      total: 0,
      paused: false,
      completed: false
    }
  }

  async startTransfer (): Promise<void> {
    if (this.state.completed || this.state.error || this.aborted) {
      return
    }

    if (!this.options.chunkSize) {
      this.chunkSize = await this.sshFs.getChunkSize()
    }

    const isDownload = this.options.type === 'download'

    try {
      if (isDownload) {
        await this.download()
      } else {
        await this.upload()
      }
      this.state.completed = true
    } catch (err) {
      this.state.error = err as Error
      throw err
    } finally {
      this.pauseTarget = null
      this.activeChannel = null
    }
  }

  private async getRemoteFileSize (remotePath: string): Promise<number> {
    const quoted = quotePosixPath(remotePath)
    const output = await this.runExec(`stat -c %s ${quoted} 2>/dev/null || stat -f %z ${quoted} 2>/dev/null`)
    return parseInt(output.trim(), 10) || 0
  }

  private runExec (cmd: string): Promise<string> {
    return new Promise((resolve, reject) => {
      this.session.exec(cmd, (err, stream) => {
        if (err) {
          return reject(err)
        }

        let out = Buffer.from('')
        stream.on('close', () => {
          resolve(out.toString())
        }).on('data', (data: Buffer) => {
          out = Buffer.concat([out, data])
        }).stderr.on('data', (data: Buffer) => {
          console.error('stderr:', data.toString())
        })
      })
    })
  }

  private async download (): Promise<void> {
    const { remotePath, localPath } = this.options

    const dir = path.dirname(localPath)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }

    this.state.total = await this.getRemoteFileSize(remotePath)

    const channel = await this.execStream(`dd if=${quotePosixPath(remotePath)} bs=${this.chunkSize}`)
    this.activeChannel = channel
    this.pauseTarget = channel
    const closePromise = this.waitForChannelClose(channel)

    const writeStream = fs.createWriteStream(localPath, { highWaterMark: this.chunkSize })

    try {
      await Promise.all([
        pipeline(this.channelToReadable(channel), this.createProgressStream(), writeStream),
        closePromise
      ])
    } catch (err) {
      // belt and braces: `channelToReadable()` already closes the channel when
      // pipeline tears the source down, but a failure raised by the exit-code
      // watcher (rather than by pipeline) must not leave the remote `dd`
      // blocked on a channel nobody reads any more
      this.activeChannel?.close()
      throw err
    }
  }

  private async upload (): Promise<void> {
    const { remotePath, localPath } = this.options

    const localStats = await fs.promises.stat(localPath)
    if (!localStats.isFile()) {
      throw new Error(`Local path is not a file: ${localPath}`)
    }
    this.state.total = localStats.size

    const channel = await this.execStream(`dd of=${quotePosixPath(remotePath)} bs=${this.chunkSize}`)
    this.activeChannel = channel
    const closePromise = this.waitForChannelClose(channel)

    const readStream = fs.createReadStream(localPath, { highWaterMark: this.chunkSize })
    this.pauseTarget = readStream

    try {
      await Promise.all([
        pipeline(readStream, this.createProgressStream(), this.getChannelWritable(channel)),
        closePromise
      ])
    } catch (err) {
      // a remote failure (e.g. the target disk is full) closes the channel
      // under us; make sure we do not leave it half open
      this.activeChannel?.close()
      throw err
    }
  }

  pause (): void {
    this.state.paused = true
    this.pauseTarget?.pause()
  }

  resume (): void {
    this.state.paused = false
    this.pauseTarget?.resume()
  }

  getState (): TransferState {
    return { ...this.state }
  }

  destroy (): void {
    this.aborted = true
    this.pauseTarget?.destroy?.(this.createAbortError())
    this.activeChannel?.close()
  }

  private createAbortError (): Error {
    return new Error('Transfer aborted')
  }

  /**
   * Wrap an exec channel in a real `Readable` so it can be used as a
   * `pipeline()` source.
   *
   * An ssh2 `ClientChannel` is a `Duplex` created with `emitClose: false`, so it
   * never emits a stream `'close'` event. `pipeline()` (and `finished()`) wait
   * for exactly that event to observe a source being torn down, which means:
   *
   *   - when the destination fails, pipeline destroys the source, but the
   *     channel never reports the close and the pipeline promise stays pending
   *     **forever** — a full local disk hung the download with no error and no
   *     rejection at all;
   *   - calling `channel.close()` by hand does not help, because that only
   *     sends CHANNEL_CLOSE on the wire and still emits no stream event.
   *
   * Feeding the channel into a plain `Readable` (which does emit `'close'`)
   * restores the normal semantics: pipeline can destroy it, the destroy closes
   * the channel — which is what unblocks the remote `dd` — and the pipeline
   * promise rejects with the original error.
   */
  private channelToReadable (channel: ClientChannel): Readable {
    const source = new Readable({
      highWaterMark: this.chunkSize,
      read: () => {
        // `read()` is also called while the transfer is paused; resuming the
        // channel unconditionally would silently defeat pause()
        if (!this.state.paused) {
          channel.resume()
        }
      }
    })

    channel.on('data', (chunk: Buffer) => {
      if (!source.push(chunk)) {
        channel.pause()
      }
    })
    // a clean EOF from the remote; deliberately *not* tied to the channel's
    // 'close', which can fire while chunks are still buffered in `source`
    channel.on('end', () => source.push(null))
    channel.on('error', (error: Error) => source.destroy(error))
    source.on('close', () => channel.close())

    return source
  }

  private createProgressStream (): Transform {
    return new Transform({
      highWaterMark: this.chunkSize,
      transform: (chunk, _encoding, callback) => {
        if (this.aborted) {
          callback(this.createAbortError())
          return
        }

        const byteLength = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk))
        this.state.transferred += byteLength

        if (this.options.onProgress) {
          const visibleTransferred = this.state.total > 0
            ? Math.min(this.state.transferred, this.state.total)
            : this.state.transferred
          this.options.onProgress(visibleTransferred, this.state.total)
        }

        if (this.options.onData) {
          this.options.onData(byteLength)
        }

        callback(null, chunk)
      }
    })
  }

  private getChannelWritable (channel: ClientChannel): NodeJS.WritableStream {
    const withStdin = channel as ClientChannel & { stdin?: NodeJS.WritableStream }
    return withStdin.stdin || channel
  }

  private execStream (cmd: string): Promise<ClientChannel> {
    return new Promise((resolve, reject) => {
      this.session.exec(cmd, (err, channel) => {
        if (err) {
          reject(err)
          return
        }
        resolve(channel)
      })
    })
  }

  private waitForChannelClose (channel: ClientChannel): Promise<void> {
    return new Promise((resolve, reject) => {
      let stderr = ''
      let settled = false

      const settle = (error?: Error) => {
        if (settled) {
          return
        }

        settled = true
        if (error) {
          reject(error)
          return
        }

        resolve()
      }

      const handleExit = (code?: number) => {
        if (this.aborted) {
          settle(this.createAbortError())
          return
        }

        if (typeof code === 'number' && code !== 0) {
          settle(new Error(stderr.trim() || `Remote command failed with exit code ${code}`))
          return
        }

        settle()
      }

      channel.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
      })
      channel.on('exit', handleExit)
      channel.on('close', handleExit)
      channel.on('error', (error: Error) => {
        settle(error)
      })
    })
  }
}
