import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  realpathSync,
  readdirSync,
  mkdtempSync,
  writeFileSync,
  existsSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { askSession } from '../session.js'

function fixture(t, mode) {
  const root = mkdtempSync(join(tmpdir(), 'mock-dsh-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cli = join(root, 'headless mock.mjs')
  const trace = join(root, 'trace')
  writeFileSync(
    cli,
    '#!/usr/bin/env node\n' +
      String.raw`
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
const mode = ${JSON.stringify(mode)}
const args = process.argv.slice(2)
const overlay = args[args.indexOf('--patch') + 1]
writeFileSync(${JSON.stringify(trace)}, JSON.stringify([overlay, process.cwd()]))
assert.equal(args[args.indexOf('--profile') + 1], 'headless')
assert.equal(args[args.indexOf('--permission-mode') + 1], 'read-only')
assert.equal(args[args.indexOf('--approval-policy') + 1], 'never')
assert(!args.includes('--session-id'))
assert(args.includes('--json') && args.at(-1) === '-')
assert(!args.join(' ').includes('prompt'))
assert.deepEqual(readdirSync('.'), [])
assert.equal(process.env.DSH_PROFILE_DIR, undefined)
console.error('private diagnostics')
if (mode === 'unready') {
  process.stdin.on('data', () => process.exit(42))
  setTimeout(() => process.exit(1), 50)
} else {
  const [{insert:[{name}]}] = JSON.parse(readFileSync(overlay))
  const {apply} = await import(name)
  let deny
  apply({tools:{guard(callback){ deny=callback }}})
  assert(deny({name:'write'}))
  assert(deny({name:'bash'}))
  let input=''
  for await (const chunk of process.stdin) input+=chunk
  assert.equal(input.trim(),'repair prompt')
  if (mode === 'hang') await new Promise(resolve=>setTimeout(resolve,10000))
  const out = event => console.log(JSON.stringify(event))
  const sessionId = 'session-943c7b07-9b99-493f-b2f0-fdb381c1e37b'
  out({type:'session',sessionId})
  out({type:'thinking',text:'private thoughts'})
  if (mode === 'tool') out({type:'tool_call'})
  if (mode !== 'missing') out({type:'final',sessionId:mode==='mismatch'?'other':sessionId,reason:{kind:'completed'},text:'{"ok":true}'})
  if (mode === 'failure') process.exitCode=1
}
`,
    { mode: 0o700 },
  )
  return {
    cli,
    workspaceRoot: join(root, 'persistent'),
    checkCleanup() {
      const [overlay, cwd] = JSON.parse(readFileSync(trace))
      assert(!existsSync(overlay))
      if (['unready', 'hang'].includes(mode)) assert(!existsSync(cwd))
      else {
        assert(cwd.startsWith(join(realpathSync(root), 'persistent', 'repair-')))
        assert.deepEqual(readdirSync(cwd), [])
      }
    },
  }
}

test('new read-only headless session receives stdin only after guard startup', async (t) => {
  const { cli, checkCleanup, workspaceRoot } = fixture(t, 'success')
  const result = await askSession({ cli, workspaceRoot, prompt: 'repair prompt', timeoutMs: 5000 })
  assert.deepEqual(result, { sessionId: 'session-943c7b07-9b99-493f-b2f0-fdb381c1e37b', text: '{"ok":true}' })
  checkCleanup()
})

for (const mode of ['failure', 'missing', 'mismatch', 'unready', 'tool', 'hang']) {
  test('headless rejects ' + mode + ' without leaking model output or diagnostics', async (t) => {
    const { cli, checkCleanup, workspaceRoot } = fixture(t, mode)
    await assert.rejects(
      askSession({ cli, workspaceRoot, prompt: 'repair prompt', timeoutMs: mode === 'hang' ? 800 : 5000 }),
      (error) => {
        assert.doesNotMatch(error.message, /private|prompt|ok|42/)
        if (mode === 'hang') assert.match(error.message, /timed out/)
        if (mode === 'unready') assert.match(error.message, /guard/)
        return true
      },
    )
    checkCleanup()
  })
}

test('missing CLI never leaks local paths in diagnostics', async () => {
  await assert.rejects(
    askSession({
      workspaceRoot: tmpdir(),
      cli: join(tmpdir(), 'missing-upgrade-doctor-cli', 'dsh'),
      prompt: 'offline fixture',
    }),
    { message: 'Unable to launch headless CLI' },
  )
})

test('failed runs preserve only the validated session id for the conversation link', async (t) => {
  const { cli, checkCleanup, workspaceRoot } = fixture(t, 'missing')
  await assert.rejects(askSession({ cli, workspaceRoot, prompt: 'repair prompt' }), (error) => {
    assert.equal(error.sessionId, 'session-943c7b07-9b99-493f-b2f0-fdb381c1e37b')
    assert.doesNotMatch(error.message, /private|prompt|thoughts/)
    return true
  })
  checkCleanup()
})
