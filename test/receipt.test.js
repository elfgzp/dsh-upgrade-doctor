import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { digest, stateRoot } from '../doctor.js'
import { repairContext } from '../index.js'

test('only the accepted repair conversation sees a matching installed patch and target', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'receipt-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const profile = join(home, 'profiles/web')
  const target = '0.4.0-rc.2'
  const root = stateRoot(profile, target)
  const candidate = join(root, 'repair-abc/candidate')
  const installed = join(profile, 'node_modules/demo')
  for (const dir of [installed, candidate]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'index.js'), 'test')
  }
  const record = {
    name: 'demo',
    folder: 'repair-abc',
    files: ['index.js'],
    after: digest(candidate),
    status: 'ready',
    proof: { runtime: target, acceptance: true },
    sessions: ['session-first', 'session-passed'],
  }
  const save = () => writeFileSync(join(root, 'plan.json'), JSON.stringify({ target, repairs: [record] }))
  save()
  const lookup = repairContext(profile, target)
  const text = (id) => lookup({ agent: { session: { id } } })
  assert.equal(text('session-other'), '')
  assert.equal(text('session-first'), '')
  assert.equal(lookup({}), '')
  assert.match(text('session-passed'), /通过.*验收.*一致/)
  writeFileSync(join(installed, 'index.js'), 'changed')
  assert.equal(text('session-passed'), '')
  writeFileSync(join(candidate, 'index.js'), 'changed')
  assert.equal(text('session-passed'), '')
  record.after = digest(candidate)
  record.proof.acceptance = false
  save()
  assert.equal(text('session-passed'), '')
  record.proof.acceptance = true
  record.files = ['../index.js']
  save()
  assert.equal(text('session-passed'), '')
})
