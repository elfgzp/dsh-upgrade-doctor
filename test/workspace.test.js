import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as session from '../session.js'

function scenario(t) {
  const root = mkdtempSync(join(tmpdir(), 'local-doctor-'))
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-repair-')))
  const cwd = join(parent, 'workspace')
  t.after(() => {
    for (const p of [root, parent]) rmSync(p, { recursive: true, force: true })
  })
  rmSync(parent, { recursive: true })
  const dir = join(root, '0.4.0-rc.2')
  mkdirSync(dir)
  const id = 'session-test-repair'
  writeFileSync(join(dir, 'plan.json'), JSON.stringify({ repairs: [{ sessions: [id] }] }))
  let listener
  const ctx = {
    on: (event, fn) => {
      assert.equal(event, 'working-directory/access')
      listener = fn
    },
  }
  session.supportLegacyWorkspaces(ctx, root)
  let visits = 0
  const access = (at = cwd, sid = id, path = null) =>
    listener({ path, agent: { session: { header: { id: sid, cwd: at } } } }, () => ++visits)
  return { root, parent, cwd, access }
}
test('a known legacy repair resumes even if the temporary directory was purged again', async (t) => {
  const { parent, cwd, access } = scenario(t)
  assert.equal(await access(), 1)
  assert.deepEqual(readdirSync(cwd), [])
  rmSync(parent, { recursive: true })
  assert.equal(await access(), 2)
  assert.deepEqual(readdirSync(cwd), [])
})
test('never creates unrelated paths, follows symlinks or handles directory changes for other sessions', async (t) => {
  const { root, parent, cwd, access } = scenario(t)
  assert.equal(await access(cwd, 'session-unrelated'), 1)
  assert.equal(await access(cwd, undefined, root), 2)
  assert.equal(await access(join(root, 'dsh-repair-AbCd12', 'workspace')), 3)
  assert(!existsSync(parent))
  assert(!existsSync(join(root, 'dsh-repair-AbCd12')))
  symlinkSync(root, parent, 'junction')
  assert.equal(await access(), 4)
  assert(!existsSync(join(root, 'workspace')))
})
