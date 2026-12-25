import { SshFs } from '../dist/esm/ssh-fs.js'
import { Transfer } from '../dist/esm/transfer.js'
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { mkdtemp, rm, writeFile, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A remote file name is attacker-controlled: anyone who can create a file in a
// folder the user browses picks the name. Every command must treat it as data.
const HOSTILE = 'report$(touch PWNED).txt'
const QUOTED = "'report$(touch PWNED).txt'"

function createMockClient () {
  const commands = []
  const mockClient = {
    exec: (cmd, opts, callback) => {
      if (typeof opts === 'function') callback = opts
      commands.push(cmd)
      const mockStream = {
        on: (event, handler) => {
          if (event === 'data') handler(Buffer.from(''))
          if (event === 'end') handler()
          return mockStream
        },
        stderr: { on: () => mockStream }
      }
      callback(null, mockStream)
    },
    getCommands: () => [...commands]
  }
  return mockClient
}

describe('SshFs quotes hostile remote paths', { concurrency: false }, () => {
  const operations = [
    ['rm', fs => fs.rm(HOSTILE), [`rm ${QUOTED}`]],
    ['rmrf', fs => fs.rmrf(HOSTILE), [`rm -rf ${QUOTED}`]],
    ['rmFolder', fs => fs.rmFolder(HOSTILE), [`rmdir ${QUOTED}`]],
    ['touch', fs => fs.touch(HOSTILE), [`touch ${QUOTED}`]],
    ['chmod', fs => fs.chmod(HOSTILE, 0o644), [`chmod 644 ${QUOTED}`]],
    ['rename', fs => fs.rename(HOSTILE, 'safe.txt'), [`mv ${QUOTED} 'safe.txt'`]],
    ['mv', fs => fs.mv(HOSTILE, 'safe.txt'), [`mv ${QUOTED} 'safe.txt'`]],
    ['cp', fs => fs.cp(HOSTILE, 'safe.txt'), [`cp -r ${QUOTED} 'safe.txt'`]],
    ['mkdir', fs => fs.mkdir(HOSTILE), [`mkdir -p ${QUOTED}`]],
    ['readlink', fs => fs.readlink(HOSTILE), [`readlink ${QUOTED}`]],
    ['realpath', fs => fs.realpath(HOSTILE), [`readlink -f ${QUOTED}`]],
    ['getFolderSize', fs => fs.getFolderSize(HOSTILE), [`du -sh ${QUOTED}`]],
    ['readFile', fs => fs.readFile(HOSTILE), [`ls -la ${QUOTED}`, `cat ${QUOTED}`]],
    ['writeFile', fs => fs.writeFile(HOSTILE, 'x', 0o644), [`printf '%s' 'x' > ${QUOTED}`, `chmod 644 ${QUOTED}`]]
  ]

  for (const [name, run, expected] of operations) {
    test(name + ' passes the name as a single literal word', async () => {
      const client = createMockClient()
      await run(new SshFs(client))
      assert.deepEqual(client.getCommands(), expected)
    })
  }

  test('list passes the name as a positional parameter', async () => {
    const client = createMockClient()
    await new SshFs(client).list(HOSTILE)
    const commands = client.getCommands()
    assert.equal(commands.length, 1)
    assert.ok(commands[0].endsWith(`sh ${QUOTED}`), commands[0])
  })

  test('backticks are quoted too', async () => {
    const client = createMockClient()
    await new SshFs(client).rm('report`touch PWNED`.txt')
    assert.deepEqual(client.getCommands(), ["rm 'report`touch PWNED`.txt'"])
  })

  test('embedded single quotes are escaped', async () => {
    const client = createMockClient()
    await new SshFs(client).rm("it's.txt")
    assert.deepEqual(client.getCommands(), ["rm 'it'\\''s.txt'"])
  })

  test('a leading dash cannot become an option', async () => {
    const client = createMockClient()
    await new SshFs(client).rmrf('-rf.txt')
    assert.deepEqual(client.getCommands(), ["rm -rf './-rf.txt'"])
  })
})

// The integration cases below drive a real POSIX shell, so they prove the name
// is inert rather than merely well-formed. Skip where no `sh` is on PATH.
const hasSh = await new Promise(resolve => {
  const child = spawn('sh', ['-c', 'exit 0'])
  child.on('error', () => resolve(false))
  child.on('close', code => resolve(code === 0))
})

function createShellSession (cwd) {
  return {
    exec: (cmd, opts, callback) => {
      if (typeof opts === 'function') callback = opts
      const child = spawn('sh', ['-c', cmd], { cwd })
      const channel = new PassThrough()
      channel.stderr = new PassThrough()
      channel.stdin = child.stdin
      channel.close = () => child.kill()
      child.stdout.pipe(channel)
      child.stderr.pipe(channel.stderr)
      child.stdin.on('error', () => {})
      let settled = false
      child.on('error', err => {
        if (!settled) {
          settled = true
          callback(err)
        }
      })
      child.on('close', code => {
        channel.emit('exit', code)
        channel.emit('close')
      })
      settled = true
      callback(null, channel)
    }
  }
}

describe('hostile file names stay inert in a real shell', {
  concurrency: false,
  skip: !hasSh
}, () => {
  async function withDir (t) {
    const dir = await mkdtemp(join(tmpdir(), 'ssh-fs-inject-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    // Remote paths are POSIX even when the test host is Windows.
    return dir.split('\\').join('/')
  }

  const at = (dir, name) => dir + '/' + name

  test('rm deletes the file without running its name', async t => {
    const dir = await withDir(t)
    await writeFile(at(dir, HOSTILE), 'hello')
    await new SshFs(createShellSession(dir)).rm(at(dir, HOSTILE))
    const left = await readdir(dir)
    assert.deepEqual(left, [])
  })

  test('a name mixing a single quote and a substitution is deleted literally', async t => {
    const dir = await withDir(t)
    const name = "it's $(touch PWNED).txt"
    await writeFile(at(dir, name), 'hello')
    await new SshFs(createShellSession(dir)).rm(at(dir, name))
    assert.deepEqual(await readdir(dir), [])
  })

  test('a leading dash is deleted as a file, not parsed as a flag', async t => {
    const dir = await withDir(t)
    await writeFile(at(dir, '-rf.txt'), 'hello')
    await new SshFs(createShellSession(dir)).rm(at(dir, '-rf.txt'))
    assert.deepEqual(await readdir(dir), [])
  })

  test('rmrf removes a directory whose child name carries a substitution', async t => {
    const dir = await withDir(t)
    const sub = at(dir, 'folder')
    await new SshFs(createShellSession(dir)).mkdir(sub)
    await writeFile(at(sub, HOSTILE), 'hello')
    await new SshFs(createShellSession(dir)).rmdir(sub)
    assert.deepEqual(await readdir(dir), [])
  })

  test('download reads the file without running its name', async t => {
    const dir = await withDir(t)
    await writeFile(at(dir, HOSTILE), 'hello')
    const localPath = at(dir, 'downloaded.bin')
    const transfer = new Transfer(new SshFs(createShellSession(dir)), {
      type: 'download',
      remotePath: at(dir, HOSTILE),
      localPath,
      chunkSize: 4096
    })
    await transfer.startTransfer()
    assert.equal(await readFile(localPath, 'utf8'), 'hello')
    assert.ok(!(await readdir(dir)).includes('PWNED'))
  })

  test('upload writes the file without running its name', async t => {
    const dir = await withDir(t)
    const localPath = at(dir, 'source.bin')
    await writeFile(localPath, 'world')
    const target = at(dir, 'up$(touch PWNED).txt')
    const transfer = new Transfer(new SshFs(createShellSession(dir)), {
      type: 'upload',
      remotePath: target,
      localPath,
      chunkSize: 4096
    })
    await transfer.startTransfer()
    assert.equal(await readFile(target, 'utf8'), 'world')
    assert.ok(!(await readdir(dir)).includes('PWNED'))
  })
})