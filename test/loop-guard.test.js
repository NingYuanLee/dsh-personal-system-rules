import test from 'node:test'
import assert from 'node:assert/strict'
import { countRepeatSteps, messageSignatures, openTodoCount, prematureStop, promisesAction, recentToolSteps, repeatStreak, silentMs, stableArguments } from '../loop-guard.js'

function fakeAgent(events) {
  return {
    session: {
      surface: { nodes: events.map((_, index) => index) },
      eventAt: (index) => events[index],
    },
  }
}

function assistant(...calls) {
  return {
    type: 'assistant/message',
    data: {
      message: {
        content: calls.map(([name, args]) => ({ type: 'tool-call', id: 'call-' + name, name, arguments: args })),
      },
    },
  }
}

function textAnswer(text) {
  return {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text }] } },
  }
}

const turnStart = { type: 'turn/start', data: {} }

test('argument key order does not change the signature', () => {
  assert.equal(stableArguments('{"a":1,"b":2}'), stableArguments('{"b":2,"a":1}'))
  assert.notEqual(stableArguments('{"a":1}'), stableArguments('{"a":2}'))
  assert.equal(stableArguments('not json'), 'not json')
})

test('messageSignatures lists only tool calls in order', () => {
  const message = {
    content: [
      { type: 'text', text: 'hi' },
      { type: 'tool-call', name: 'read', arguments: '{"file_path":"a.md"}' },
      { type: 'tool-call', name: 'grep', arguments: '{"pattern":"x"}' },
    ],
  }
  assert.equal(messageSignatures(message).length, 2)
  assert.ok(messageSignatures(message)[0].startsWith('read\u0000'))
})

test('repeated identical tool calls build a streak', () => {
  const agent = fakeAgent([
    turnStart,
    assistant(['read', '{"file_path":"a.md"}']),
    assistant(['read', '{"file_path":"a.md"}']),
    assistant(['read', '{"file_path":"a.md"}']),
  ])
  assert.equal(countRepeatSteps(agent).streak, 3)
})

test('a different call or a text-only answer ends the streak', () => {
  const different = fakeAgent([
    turnStart,
    assistant(['read', '{"file_path":"a.md"}']),
    assistant(['read', '{"file_path":"a.md"}']),
    assistant(['read', '{"file_path":"b.md"}']),
  ])
  assert.equal(countRepeatSteps(different).streak, 1)

  const answered = fakeAgent([
    turnStart,
    assistant(['read', '{"file_path":"a.md"}']),
    assistant(['read', '{"file_path":"a.md"}']),
    textAnswer('done'),
  ])
  assert.equal(countRepeatSteps(answered).streak, 0)
})

test('repeatStreak ignores an empty step list', () => {
  assert.deepEqual(repeatStreak([]), { streak: 0, signature: '' })
  assert.equal(recentToolSteps(fakeAgent([])).length, 0)
})

/**
 * One assistant step whose `todo_write` call carries the complete list. The
 * `todo/write` event the tool appends is log-only, so this tool call is the only
 * form the guard can see on the surface.
 */
function todoWrite(todos) {
  return assistant(['todo_write', JSON.stringify({ todos })])
}

test('openTodoCount reads the newest list in the current turn only', () => {
  const agent = fakeAgent([
    turnStart,
    todoWrite([{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'pending' }]),
    assistant(['read', '{"file_path":"a.md"}']),
    todoWrite([{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }]),
    assistant(['read', '{"file_path":"b.md"}']),
  ])
  assert.deepEqual(openTodoCount(agent), { hasList: true, open: 1 })

  const olderTurn = fakeAgent([
    turnStart,
    todoWrite([{ content: 'old', status: 'in_progress' }]),
    turnStart,
    assistant(['read', '{"file_path":"b.md"}']),
  ])
  assert.deepEqual(openTodoCount(olderTurn), { hasList: false, open: 0 }, 'an older turn list is not evidence')

  const logOnly = fakeAgent([
    turnStart,
    { type: 'todo/write', data: { todos: [{ content: 'a', status: 'in_progress' }] } },
    assistant(['read', '{"file_path":"a.md"}']),
  ])
  assert.deepEqual(openTodoCount(logOnly), { hasList: false, open: 0 }, 'a log-only todo/write event never reaches the surface')
})

test('promisesAction matches announcements, not delivered answers', () => {
  assert.equal(promisesAction('接下来我先检查配置，然后继续执行。'), true)
  assert.equal(promisesAction("I'll check the config next."), true)
  assert.equal(promisesAction('结论是配置已经生效，不需要再改。'), false)
  assert.equal(promisesAction('已经完成：共修改 3 个文件，测试全部通过。接下来我会说明限制。'), false, 'a completed outcome wins over a later promise phrase')
  const longExplanation = '这是正常说明。'.repeat(90) + '接下来模型会收到结果。'
  assert.equal(promisesAction(longExplanation), false, 'a long delivered explanation is not announcement-only')
  assert.equal(promisesAction(''), false)
})

test('prematureStop reconciles an open list and catches announcement-only turns', () => {
  const reconcile = fakeAgent([
    turnStart,
    todoWrite([{ content: 'a', status: 'in_progress' }]),
    textAnswer('先说明一句'),
  ])
  assert.deepEqual(prematureStop(reconcile), { kind: 'reconcile', open: 1 })

  const finished = fakeAgent([
    turnStart,
    todoWrite([{ content: 'a', status: 'completed' }]),
    textAnswer('全部完成'),
  ])
  assert.deepEqual(prematureStop(finished), { kind: 'none' })

  const announcement = fakeAgent([turnStart, textAnswer('接下来我先检查配置。')])
  assert.deepEqual(prematureStop(announcement), { kind: 'announcement' })

  const plainAnswer = fakeAgent([turnStart, textAnswer('答案是 42。')])
  assert.deepEqual(prematureStop(plainAnswer), { kind: 'none' })
})

/** One silent assistant step stamped with an epoch-millisecond time. */
function silentAt(time) {
  return {
    type: 'assistant/message',
    time,
    data: { message: { content: [{ type: 'tool-call', name: 'read', arguments: '{"file_path":"a.md"}' }] } },
  }
}

test('silentMs measures from the newest visible text', () => {
  const now = 1_000_000
  const agent = fakeAgent([
    { type: 'turn/start', time: now - 300_000, data: {} },
    { type: 'assistant/message', time: now - 200_000, data: { message: { content: [{ type: 'text', text: '先说明一句' }] } } },
    silentAt(now - 100_000),
  ])
  assert.equal(silentMs(agent, now), 200_000, 'the silent step alone does not reset the clock')
})

test('silentMs falls back to the turn boundary before any visible text', () => {
  const now = 1_000_000
  const agent = fakeAgent([
    { type: 'user/message', time: now - 400_000, data: { source: { kind: 'user' } } },
    { type: 'turn/start', time: now - 390_000, data: {} },
    silentAt(now - 350_000),
  ])
  assert.equal(silentMs(agent, now), 390_000)
})

test('silentMs is zero without a datable surface', () => {
  assert.equal(silentMs(fakeAgent([]), 1_000), 0)
  assert.equal(silentMs(fakeAgent([turnStart]), 1_000), 0, 'events without a time are not guessed')
})
