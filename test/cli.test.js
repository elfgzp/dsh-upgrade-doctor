import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

test('CLI inspects offline without creating state, refuses unsafe arguments', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'doctor-cli-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dir = join(home, 'profiles/desktop')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{"dependencies":{"missing":"1.0.0"}}')
  const run = (...args) =>
    spawnSync(process.execPath, ['cli.js', ...args], {
      env: { ...process.env, DSH_HOME: home },
      encoding: 'utf8',
    })
  const result = run('check', '--current', '0.4.0-rc.1', '--target', '0.4.0-rc.2', '--json')
  assert.equal(result.status, 2)
  assert.equal(JSON.parse(result.stdout).issues[0].name, 'missing')
  assert.equal(existsSync(join(home, 'upgrade-doctor')), false)
  assert.equal(run('apply', '--target', '0.4.0-rc.2', '--current', '0.4.0-rc.2').status, 1)
  assert.equal(run('check', '--profile', '../escape', '--target', '0.4.0-rc.2').status, 1)
  assert.equal(run('--help').status, 0)
})
