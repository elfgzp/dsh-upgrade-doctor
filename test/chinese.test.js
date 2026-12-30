import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { proposalPrompt, applyProposal } from '../candidate.js'

const target = '0.4.0-rc.2'
const file = 'cordis.patch.yml'
const before = '- id: guard\n  name: dsh-example\n'
const after = '- insert:\n    - id: guard\n      name: dsh-example\n'
const files = { [file]: before }

test('first attempt and fork ask for a Chinese explanation and terminal edits only on turn one', () => {
  for (const fallback of [false, true]) {
    const prompt = proposalPrompt({ name: 'dsh-example', target, files, fallback, failed: 'validation' })
    const instructions = prompt.slice(0, prompt.lastIndexOf('\n'))
    assert.match(instructions, /仅[^\n。]*首轮/)
    assert.match(instructions, /先[^\n。]*中文[^\n。]*最后[^\n。]*JSON/)
    assert.match(instructions, /后续[^\n。]*中文/)
    assert.match(instructions, /说中文/)
    assert.match(instructions, /修好了吗/)
    assert.match(instructions, /不要重复[^\n。]*补丁/)
    assert.match(instructions, /不能确认[^\n。]*生效/)
    assert.doesNotMatch(instructions, /Return only valid JSON/i)
    assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)).files, files)
  }
})

test('Chinese prose may precede edits but cannot replace them or bypass validation', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'doctor-chinese-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, file)
  writeFileSync(path, before)
  const intro = '建议用插入项注册缺失的插件。方案待验证，尚未应用。\n'
  const response = (replacement) => intro + JSON.stringify({ edits: [{ file, before, after: replacement }] })
  assert.throws(() => applyProposal(dir, files, intro, target), /Expected structured edits/)
  assert.throws(() => applyProposal(dir, files, response(after) + '\n结束', target), /Malformed repair/)
  assert.throws(
    () => applyProposal(dir, files, response(after.replace('guard', 'other')), target),
    /configuration/,
  )
  assert.equal(readFileSync(path, 'utf8'), before)
  assert.deepEqual(applyProposal(dir, files, response(after), target), [file])
  assert.equal(readFileSync(path, 'utf8'), after)
})
