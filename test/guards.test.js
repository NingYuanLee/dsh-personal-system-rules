import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const PRE_STEP = 'agent/pre-step'

function fakeAgent(events, cancel = () => {}) {
  return {
    cancel,
    session: {
      surface: { nodes: events.map((_, index) => index) },
      eventAt: (index) => events[index],
    },
  }
}

function assistant(calls = [], texts = []) {
  return {
    type: 'assistant/message',
    data: {
      message: {
        content: [
          ...texts.map((text) => ({ type: 'text', text })),
          ...calls.map(([name, args]) => ({ type: 'tool-call', id: 'call-' + name, name, arguments: args })),
        ],
      },
    },
  }
}

const turnStart = { type: 'turn/start', data: {} }
const enter = { kind: 'enter', messages: [] }

/** Tag one surface event with its epoch-millisecond time. */
function at(event, time) {
  return { ...event, time }
}

function mount(config) {
  const handlers = {}
  const disposers = []
  const ctx = {
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    on(event, handler) {
      handlers[event] = handler
      return () => { delete handlers[event] }
    },
    systemPrompt: { section: () => () => {} },
    provide() {},
  }
  apply(ctx, config)
  return {
    preStep: (agent) => handlers[PRE_STEP]({ agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal }, async () => enter),
    dispose: () => { for (const dispose of disposers) dispose() },
  }
}

test('the loop guard adds one reminder once the repeat limit is reached', async () => {
  const mounted = mount({ maxSilentSeconds: 0, repeatLimit: 2, repeatAction: 'remind', repeatReminder: '重复 {count} 步了，换一种做法。' })
  try {
    const agent = fakeAgent([
      turnStart,
      assistant([['read', '{"file_path":"a.md"}']]),
      assistant([['read', '{"file_path":"a.md"}']]),
    ])
    const decision = await mounted.preStep(agent)
    assert.equal(decision.kind, 'enter')
    assert.equal(decision.messages.length, 1)
    assert.match(decision.messages[0].content[0].text, /重复 2 步/)
    const again = await mounted.preStep(agent)
    assert.equal(again.messages.length, 0, 'one reminder per streak chunk')
  } finally {
    mounted.dispose()
  }
})

test('the loop guard stops the turn through agent.cancel when configured to stop', async () => {
  const calls = []
  const mounted = mount({ maxSilentSeconds: 0, repeatLimit: 2, repeatAction: 'stop' })
  try {
    const agent = fakeAgent([
      turnStart,
      assistant([['read', '{"file_path":"a.md"}']]),
      assistant([['read', '{"file_path":"a.md"}']]),
    ], (cause, options) => calls.push({ cause, options }))
    const decision = await mounted.preStep(agent)
    assert.equal(decision.kind, 'enter')
    assert.equal(decision.messages.length, 0)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], { cause: { kind: 'user' }, options: { keepInbox: true } })
  } finally {
    mounted.dispose()
  }
})

test('the merged silent guard still reminds steps without visible text', async () => {
  const mounted = mount({ maxSilentSeconds: 60, repeatLimit: 0, silentReminder: '说明进展 {count}' })
  try {
    const now = Date.now()
    const quiet = fakeAgent([
      at(turnStart, now - 5 * 60_000),
      at(assistant([['read', '{"file_path":"a.md"}']]), now - 4 * 60_000),
    ])
    const decision = await mounted.preStep(quiet)
    assert.equal(decision.messages.length, 1)
    assert.match(decision.messages[0].content[0].text, /说明进展 30[0-9]/)

    const narrated = fakeAgent([
      at(turnStart, now - 5 * 60_000),
      at(assistant([['read', '{"file_path":"a.md"}']], ['先看现状']), now - 5_000),
    ])
    assert.equal((await mounted.preStep(narrated)).messages.length, 0, 'a visible line resets the silence')
  } finally {
    mounted.dispose()
  }
})

test('the default silent reminder tells the model not to stop after one sentence', async () => {
  const mounted = mount({ maxSilentSeconds: 60, repeatLimit: 0 })
  try {
    const now = Date.now()
    const quiet = fakeAgent([
      at(turnStart, now - 5 * 60_000),
      at(assistant([['read', '{"file_path":"a.md"}']]), now - 4 * 60_000),
    ])
    const decision = await mounted.preStep(quiet)
    assert.equal(decision.messages.length, 1)
    const text = decision.messages[0].content[0].text
    assert.match(text, /自动提醒/, 'frames itself as automatic, not a user message')
    assert.match(text, /不要停下|不要只发一句话就结束/, 'forbids a text-only stopping reply')
    assert.match(text, /同一条回复里.*继续调用工具/, 'binds the progress line to a tool call in the same reply')
    assert.doesNotMatch(text, /请在本步开头用一句话说明/, 'the old say-one-sentence-first wording is gone')
  } finally {
    mounted.dispose()
  }
})

function mountContinuation(config) {
  const handlers = {}
  const disposers = []
  const ctx = {
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    on(event, handler) {
      handlers[event] = handler
      return () => { delete handlers[event] }
    },
    systemPrompt: { section: () => () => {} },
    provide() {},
  }
  apply(ctx, config)
  return {
    turnStopping: (agent) => handlers['agent/turn-stopping']({ agent, turn: 1, signal: new AbortController().signal }),
    dispose: () => { for (const dispose of disposers) dispose() },
  }
}

function steerAgent(events) {
  const steered = []
  const agent = fakeAgent(events)
  agent.steer = (message) => steered.push(message)
  return { agent, steered }
}

test('the continuation guard steers a text-only turn end with open todo items', () => {
  const mounted = mountContinuation({ maxSilentSeconds: 0, repeatLimit: 0 })
  try {
    const { agent, steered } = steerAgent([
      turnStart,
      todoWrite([{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'pending' }]),
      assistant([], ['先说明一句']),
    ])
    mounted.turnStopping(agent)
    assert.equal(steered.length, 1, 'a premature text-only stop is steered back')
    assert.match(steered[0].content[0].text, /自动续行/)
    assert.match(steered[0].content[0].text, /还有 2 项未标完成/)
    assert.match(steered[0].content[0].text, /先对账/, 'an open list earns reconciliation, not an unfinished verdict')
  } finally {
    mounted.dispose()
  }
})

test('the continuation guard lets finished or listless turns close', () => {
  const mounted = mountContinuation({ maxSilentSeconds: 0, repeatLimit: 0 })
  try {
    const finished = steerAgent([
      turnStart,
      todoWrite([{ content: 'a', status: 'completed' }]),
      assistant([], ['全部完成']),
    ])
    mounted.turnStopping(finished.agent)
    assert.equal(finished.steered.length, 0, 'an all-completed list ends legitimately')

    const listless = steerAgent([turnStart, assistant([], ['短任务直接答复'])])
    mounted.turnStopping(listless.agent)
    assert.equal(listless.steered.length, 0, 'no todo list means the model may be done')

    const toolStep = steerAgent([
      turnStart,
      todoWrite([{ content: 'a', status: 'in_progress' }]),
      assistant([['read', '{"file_path":"a.md"}']], ['继续做']),
    ])
    mounted.turnStopping(toolStep.agent)
    assert.equal(toolStep.steered.length, 0, 'a tool-carrying step is not a text-only stop')
  } finally {
    mounted.dispose()
  }
})

test('the continuation guard stops steering after the per-agent budget', () => {
  const mounted = mountContinuation({ maxSilentSeconds: 0, repeatLimit: 0, maxContinuations: 2 })
  try {
    const { agent, steered } = steerAgent([
      turnStart,
      todoWrite([{ content: 'a', status: 'in_progress' }]),
      assistant([], ['又停下了']),
    ])
    mounted.turnStopping(agent)
    mounted.turnStopping(agent)
    mounted.turnStopping(agent)
    assert.equal(steered.length, 2, 'the budget caps forced continuations')
  } finally {
    mounted.dispose()
  }
})

test('the continuation guard can be disabled', () => {
  const mounted = mountContinuation({ maxSilentSeconds: 0, repeatLimit: 0, continuationGuard: false })
  try {
    const { agent, steered } = steerAgent([
      turnStart,
      todoWrite([{ content: 'a', status: 'in_progress' }]),
      assistant([], ['停下']),
    ])
    mounted.turnStopping(agent)
    assert.equal(steered.length, 0)
  } finally {
    mounted.dispose()
  }
})

test('the silent guard stays quiet while the user has waited less than the limit', async () => {
  const mounted = mount({ maxSilentSeconds: 60, repeatLimit: 0 })
  try {
    const now = Date.now()
    const quick = fakeAgent([
      at(turnStart, now - 10_000),
      at(assistant([['read', '{"file_path":"a.md"}']]), now - 9_000),
      at(assistant([['read', '{"file_path":"b.md"}']]), now - 8_000),
    ])
    assert.equal((await mounted.preStep(quick)).messages.length, 0, 'two quick steps are not a silence')
  } finally {
    mounted.dispose()
  }
})

test('the silent guard reminds once per further interval of silence', async () => {
  const mounted = mount({ maxSilentSeconds: 60, repeatLimit: 0 })
  try {
    const now = Date.now()
    const visible = at(assistant([['read', '{"file_path":"a.md"}']], ['先说一句']), now - 61_000)
    const agent = growingAgent([
      at(turnStart, now - 70_000),
      visible,
      at(assistant([['read', '{"file_path":"b.md"}']]), now - 60_000),
    ])
    assert.equal((await mounted.preStep(agent)).messages.length, 1, '61 s of silence crosses the limit')
    assert.equal((await mounted.preStep(agent)).messages.length, 0, 'the same interval is not repeated')

    visible.time -= 60_000
    assert.equal((await mounted.preStep(agent)).messages.length, 1, 'another full interval reminds again')
  } finally {
    mounted.dispose()
  }
})

/** One assistant step whose `todo_write` call carries the complete list. */
function todoWrite(todos) {
  return assistant([['todo_write', JSON.stringify({ todos })]])
}

/** Agent whose surface tracks an events array that the test keeps growing. */
function growingAgent(events) {
  return {
    cancel: () => {},
    session: {
      get surface() {
        return { nodes: events.map((_, index) => index) }
      },
      eventAt: (index) => events[index],
    },
  }
}

test('the head-down guard merges silence and repetition into one notice per step', async () => {
  const mounted = mount({
    maxSilentSeconds: 60,
    silentReminder: '已静默 {count} 秒，说明进展并继续调用工具',
    repeatLimit: 2,
    repeatAction: 'remind',
    repeatReminder: '已重复 {count} 步，说明阻塞并换做法',
  })
  try {
    const now = Date.now()
    const agent = fakeAgent([
      at(turnStart, now - 5 * 60_000),
      at(assistant([['read', '{"file_path":"a.md"}']]), now - 4 * 60_000),
      at(assistant([['read', '{"file_path":"a.md"}']]), now - 4 * 60_000 + 1_000),
    ])
    const decision = await mounted.preStep(agent)
    assert.equal(decision.messages.length, 1, 'two symptoms still produce a single notice')
    assert.match(decision.messages[0].content[0].text, /已静默 30[0-9] 秒/)
    assert.match(decision.messages[0].content[0].text, /已重复 2 步/)
    const again = await mounted.preStep(agent)
    assert.equal(again.messages.length, 0, 'the merged notice is not repeated inside the same chunks')
  } finally {
    mounted.dispose()
  }
})

test('the continuation guard steers an announcement-only turn with no tool calls', () => {
  const mounted = mountContinuation({ maxSilentSeconds: 0, repeatLimit: 0 })
  try {
    const { agent, steered } = steerAgent([
      turnStart,
      assistant([], ['接下来我先检查配置，然后继续执行。']),
    ])
    mounted.turnStopping(agent)
    assert.equal(steered.length, 1, 'announcing work without any tool call is steered back')
    assert.match(steered[0].content[0].text, /没有调用任何工具/)

    const answered = steerAgent([
      turnStart,
      assistant([], ['结论是配置已经生效，不需要再改。']),
    ])
    mounted.turnStopping(answered.agent)
    assert.equal(answered.steered.length, 0, 'a delivered conclusion is left alone')

    const explained = steerAgent([
      turnStart,
      assistant([], ['这是完整解释。'.repeat(90) + '接下来模型会收到结果。']),
    ])
    mounted.turnStopping(explained.agent)
    assert.equal(explained.steered.length, 0, 'a long explanation mentioning a next step is not hooked')

    const worked = steerAgent([
      turnStart,
      assistant([['read', '{"file_path":"a.md"}']], ['正在继续处理中']),
      assistant([], ['接下来我会继续。']),
    ])
    mounted.turnStopping(worked.agent)
    assert.equal(worked.steered.length, 0, 'a turn that did call tools is not announcement-only')
  } finally {
    mounted.dispose()
  }
})
