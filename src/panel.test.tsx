import { assert, mockHost, mount, test } from 'orca/testing'
import { fixtureSnapshot } from './fixture.ts'
import * as panel from './panel'

test('loads and renders all four logical agents', async () => {
  const snapshot = fixtureSnapshot()
  const host = mockHost({ requests: { 'usage.get': () => snapshot } })
  const view = await mount(panel, { host })

  assert.ok(view.find({ text: 'Token 用量' }))
  const drawn = JSON.stringify(view.tree())
  for (const label of ['Codex', 'Claude Code', 'Antigravity', 'Devin CLI']) {
    assert.ok(drawn.includes(label), label)
  }
  assert.ok(drawn.includes('总量'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('agent filter narrows the overview rows and total', async () => {
  const snapshot = fixtureSnapshot()
  const host = mockHost({ requests: { 'usage.get': () => snapshot } })
  const view = await mount(panel, { host })
  await view.select({ label: 'Agent' }, 'antigravity')

  const drawn = JSON.stringify(view.tree())
  assert.ok(drawn.includes('Antigravity'))
  assert.ok(drawn.includes('Antigravity 合计'))
  assert.ok(drawn.includes('13,640'))
  assert.ok(!drawn.includes('Antigravity IDE'))
  assert.ok(!drawn.includes('Antigravity CLI'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('refresh asks the worker for fresh data', async () => {
  const snapshot = fixtureSnapshot()
  const inputs: unknown[] = []
  const host = mockHost({
    requests: {
      'usage.get': (input) => {
        inputs.push(input)
        return snapshot
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: '刷新' })

  assert.equal(inputs.length, 2)
  assert.deepEqual(inputs[1], { range: { preset: 'week' }, refresh: true })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('worker post replaces the visible snapshot', async () => {
  const snapshot = fixtureSnapshot()
  const host = mockHost({ requests: { 'usage.get': () => snapshot } })
  const view = await mount(panel, { host })
  const replacement = {
    ...snapshot,
    overall: { ...snapshot.overall, total: 987654 }
  }

  await view.post('usage.changed', { snapshot: replacement })
  assert.ok(JSON.stringify(view.tree()).includes('987,654'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
