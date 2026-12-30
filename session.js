import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rm, copyFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const guardPath = fileURLToPath(new URL('./guard.js', import.meta.url))
const maxOutput = 4 * 1024 * 1024

function runHeadless({ cli, cwd, overlay, prompt, timeoutMs }) {
  const marker = 'upgrade-doctor-guard-' + randomUUID()
  const env = { ...process.env, DSH_PERMISSION_MODE: 'read-only', DSH_DOCTOR_GUARD: marker }
  for (const key of [
    'DSH_PROFILE',
    'DSH_PROFILE_DIR',
    'DSH_SESSION_ID',
    'DSH_AGENT_ID',
    'DSH_WEB_URL',
    'DSH_DESKTOP',
    'DSH_DESKTOP_HOST',
    'ELECTRON_RUN_AS_NODE',
    'GIT_CONFIG_COUNT',
  ]) {
    delete env[key]
  }
  if (process.platform === 'darwin') {
    env.PATH = [env.PATH, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
      .filter(Boolean)
      .join(delimiter)
  }
  const args = [
    '--profile',
    'headless',
    '--patch',
    overlay,
    '--permission-mode',
    'read-only',
    '--approval-policy',
    'never',
    '--json',
    '-',
  ]
  return new Promise((resolve, reject) => {
    const child = spawn(cli, args, { cwd, env, windowsHide: true })
    let markerBuffer = '',
      buffer = '',
      bytes = 0,
      ready = false
    let sessionId, final, failure
    function stop(message) {
      if (failure) return
      failure = Error(message)
      child.kill('SIGKILL')
    }
    const timeout = setTimeout(
      () => stop(ready ? 'Headless session timed out' : 'Headless tool guard timed out'),
      timeoutMs,
    )
    child.on('error', () => stop('Unable to launch headless CLI'))
    child.stdin.on('error', () => stop('Headless input unavailable'))
    // The runner awaits loader startup before reading stdin. A missing guard
    // therefore never receives the prompt, even when a plugin silently fails.
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      if (ready || failure) return
      markerBuffer += chunk
      if (markerBuffer.includes(marker)) {
        ready = true
        markerBuffer = ''
        child.stdin.end(prompt)
      } else {
        markerBuffer = markerBuffer.slice(-marker.length)
      }
    })

    function consume(line) {
      if (!line.trim() || failure) return
      let event
      try {
        event = JSON.parse(line)
      } catch {
        return stop('Invalid headless event stream')
      }
      if (event?.type === 'error') return stop('Headless model request failed')
      if (event?.type === 'tool_call' || event?.type === 'tool_result')
        return stop('Headless session tried a tool')
      if (event?.type === 'session') {
        if (
          sessionId ||
          typeof event.sessionId !== 'string' ||
          !/^session-[A-Za-z0-9_-]{1,120}$/.test(event.sessionId)
        ) {
          return stop('Invalid headless session identity')
        }
        sessionId = event.sessionId
      }
      if (event?.type === 'final') {
        if (
          final ||
          !sessionId ||
          event.sessionId !== sessionId ||
          event.reason?.kind !== 'completed' ||
          typeof event.text !== 'string' ||
          !event.text.trim()
        )
          return stop('Incomplete headless result')
        final = { sessionId, text: event.text }
      }
    }
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      bytes += Buffer.byteLength(chunk)
      if (bytes > maxOutput) return stop('Headless output limit exceeded')
      const lines = (buffer + chunk).split('\n')
      buffer = lines.pop()
      for (const line of lines) consume(line)
    })
    child.once('close', (code) => {
      clearTimeout(timeout)
      consume(buffer)
      if (!ready) failure ??= Error('Headless tool guard failed to activate')
      if (code !== 0 || !final) failure ??= Error('Headless session did not complete')
      if (failure) {
        if (sessionId) failure.sessionId = sessionId
        reject(failure)
      } else resolve(final)
    })
  })
}

export async function askSession({
  prompt,
  cli = process.env.DSH_DOCTOR_HEADLESS || 'dsh',
  timeoutMs = 120000,
}) {
  if (typeof prompt !== 'string' || !prompt.trim() || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw Error('Invalid headless session options')
  }
  const dir = await mkdtemp(join(tmpdir(), 'dsh-repair-'))
  try {
    const cwd = join(dir, 'workspace')
    const overlay = join(dir, 'guard.yml')
    await mkdir(cwd, { mode: 0o700 })
    // Standalone ESM guard has no Desktop UI dependencies. Headless may run
    // a different release from the Desktop package that launched this session.
    const guard = join(dir, 'guard.mjs')
    await copyFile(guardPath, guard)
    await writeFile(overlay, JSON.stringify([{ insert: [{ id: 'upgrade-doctor-guard', name: guard }] }]), {
      mode: 0o600,
    })
    return await runHeadless({ cli, cwd, overlay, prompt, timeoutMs })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
