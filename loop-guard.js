/**
 * Pure helpers for the two consolidated guards: anti-head-down (silence and
 * repeated identical actions, judged in `agent/pre-step`) and anti-fake-stop
 * (a text-only turn end judged by `prematureStop()` at `agent/turn-stopping`).
 *
 * A "repeat step" is one assistant message whose ordered tool calls are
 * identical to the previous assistant message's calls: same tool names and the
 * same arguments (key order normalised). Text-only steps and new user turns end
 * the streak. Keeping this pure makes the detection unit-testable without a
 * live agent session.
 */

/** Stable JSON text for one tool call's raw argument string. */
export function stableArguments(raw) {
  if (typeof raw !== 'string') return ''
  const source = raw.trim()
  if (source === '') return ''
  let parsed
  try {
    parsed = JSON.parse(source)
  } catch {
    return source
  }
  return stableJson(parsed)
}

function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']'
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}'
  }
  return JSON.stringify(value) ?? 'null'
}

/** Signatures of the tool calls carried by one assistant message, in order. */
export function messageSignatures(message) {
  const content = message?.content
  if (!Array.isArray(content)) return []
  return content
    .filter((part) => part?.type === 'tool-call' && typeof part.name === 'string')
    .map((part) => part.name + '\u0000' + stableArguments(part.arguments))
}

/**
 * Assistant messages since the latest user turn, ordered oldest to newest.
 * A text-only assistant message ends the collection: the action streak is over.
 * @param {object} agent live agent (session surface + eventAt)
 */
export function recentToolSteps(agent) {
  const nodes = agent?.session?.surface?.nodes
  if (!Array.isArray(nodes)) return []
  const steps = []
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const event = agent.session.eventAt(nodes[index])
    if (event === undefined) continue
    if (event.type === 'assistant/message') {
      const signatures = messageSignatures(event.data?.message)
      if (signatures.length === 0) break
      steps.push(signatures)
      continue
    }
    if (event.type === 'turn/start') break
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') break
  }
  return steps.reverse()
}

/**
 * Length of the trailing run of identical tool-call steps.
 * @param {string[][]} steps chronological signature lists
 * @returns {{ streak: number, signature: string }}
 */
export function repeatStreak(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return { streak: 0, signature: '' }
  const latest = steps[steps.length - 1]
  if (latest.length === 0) return { streak: 0, signature: '' }
  const key = JSON.stringify(latest)
  let streak = 0
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    if (JSON.stringify(steps[index]) !== key) break
    streak += 1
  }
  return { streak, signature: key }
}

/**
 * Consecutive identical tool-call steps in the current turn.
 * @param {object} agent live agent
 */
export function countRepeatSteps(agent) {
  return repeatStreak(recentToolSteps(agent))
}

/** Name of the tool whose call carries the complete task list. */
const TODO_TOOL_NAME = 'todo_write'

/** Whether one assistant message carries visible text the user can read. */
export function hasVisibleText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return false
  return content.some((part) => part?.type === 'text' && String(part.text ?? '').trim() !== '')
}

/**
 * Milliseconds since the model last showed the user something readable.
 *
 * Measured from the newest assistant message with visible text; when the turn
 * has shown none yet, from the newest turn boundary. A step-count threshold
 * cannot express this: one long tool step can hold the user in silence for ten
 * minutes while still counting as a single step.
 * @param {object} agent live agent (session surface + eventAt)
 * @param {number} [now] reference clock in epoch milliseconds
 * @returns {number} elapsed milliseconds, 0 when nothing datable is on the surface
 */
export function silentMs(agent, now = Date.now()) {
  const nodes = agent?.session?.surface?.nodes
  if (!Array.isArray(nodes)) return 0
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const event = agent.session.eventAt(nodes[index])
    if (event === undefined) continue
    const time = Number(event.time)
    if (!Number.isFinite(time)) continue
    if (event.type === 'assistant/message') {
      if (hasVisibleText(event.data?.message)) return Math.max(0, now - time)
      continue
    }
    if (event.type === 'turn/start') return Math.max(0, now - time)
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') return Math.max(0, now - time)
  }
  return 0
}

/**
 * The task list a `todo_write` call carries, or null when the message made none.
 *
 * The `todo/write` session event the tool appends is log-only: the surface
 * carries message-producing events only (`system`/`developer`/`user`/
 * `assistant` messages and `tool/result`), so a guard reading
 * `session.surface.nodes` can never see that event. The model's own tool call
 * is the surface-visible record of the same list.
 * @param {object} message one assistant message
 * @returns {object[] | null}
 */
export function todoWriteList(message) {
  const content = message?.content
  if (!Array.isArray(content)) return null
  let todos = null
  for (const part of content) {
    if (part?.type !== 'tool-call' || part.name !== TODO_TOOL_NAME) continue
    todos = parseTodoList(part.arguments) ?? todos
  }
  return todos
}

/** Parse a `todo_write` argument string into its todo array, or null. */
function parseTodoList(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.todos)) return null
  return parsed.todos
}

/**
 * Steps taken since the newest `todo_write` call in the current turn, plus how
 * many items that list left `in_progress`.
 *
 * A list written in an earlier turn is not counted: the scan stops at the turn
 * boundary, and the todos projection is itself reset by `turn/start`.
 * `hasList` is false when the turn wrote no list yet: the model may be skipping
 * todos on purpose (short tasks), so callers must not nag in that case.
 * @param {object} agent live agent (session surface + eventAt)
 * @returns {{ steps: number, inProgress: number, hasList: boolean }}
 */
/**
 * The newest todo list written in the current turn, or null when none was.
 * @param {object} agent live agent (session surface + eventAt)
 * @returns {object[] | null}
 */
export function newestTodoList(agent) {
  const nodes = agent?.session?.surface?.nodes
  if (!Array.isArray(nodes)) return null
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const event = agent.session.eventAt(nodes[index])
    if (event === undefined) continue
    if (event.type === 'assistant/message') {
      const todos = todoWriteList(event.data?.message)
      if (todos !== null) return todos
      continue
    }
    if (event.type === 'turn/start') break
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') break
  }
  return null
}

/**
 * Unfinished items in the current turn's newest todo list. This is the
 * evidence the turn-stopping continuation uses: a text-only turn end with
 * items still open is a premature stop, while an all-completed list is a
 * legitimate finish and must not be overridden.
 * @param {object} agent live agent (session surface + eventAt)
 * @returns {{ hasList: boolean, open: number }}
 */
export function openTodoCount(agent) {
  const todos = newestTodoList(agent)
  if (todos === null) return { hasList: false, open: 0 }
  return { hasList: true, open: todos.filter((todo) => todo?.status !== 'completed').length }
}

/** Visible text of one assistant message, concatenated. */
export function visibleText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content.filter((part) => part?.type === 'text').map((part) => String(part.text ?? '')).join('\n')
}

/** Tool calls made in the current turn (scan stops at the turn boundary). */
export function turnToolCallCount(agent) {
  const nodes = agent?.session?.surface?.nodes
  if (!Array.isArray(nodes)) return 0
  let count = 0
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const event = agent.session.eventAt(nodes[index])
    if (event === undefined) continue
    if (event.type === 'assistant/message') {
      count += messageSignatures(event.data?.message).length
      continue
    }
    if (event.type === 'turn/start') break
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') break
  }
  return count
}

/** Newest visible assistant text in the current turn, or '' when none. */
export function lastVisibleText(agent) {
  const nodes = agent?.session?.surface?.nodes
  if (!Array.isArray(nodes)) return ''
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const event = agent.session.eventAt(nodes[index])
    if (event === undefined) continue
    if (event.type === 'assistant/message') {
      const text = visibleText(event.data?.message)
      if (text.trim() !== '') return text
      continue
    }
    if (event.type === 'turn/start') break
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') break
  }
  return ''
}

const ACTION_PROMISE_PATTERNS = [
  /接下来(?:我)?(?:要|会|来|先)/,
  /我(?:先|来|现在|接下来|马上|这就)/,
  /(?:现在|马上|这就)(?:开始|执行|处理|继续|查|改|做)/,
  /正在(?:继续|执行|处理|推进)/,
  /继续(?:执行|推进|处理|调用工具)/,
  /让我(?:先|来)/,
  /\bi(?:'ll| will)\b.*\b(?:start|check|run|fix|continue|do)\b/i,
  /\blet me\b.*\b(?:start|check|run|fix|continue)\b/i,
  /\bcontinuing\b|\bnext,? i\b/i,
]

/** Text that already gives the user a conclusion, blocker, or closing. */
const DELIVERY_MARKER_PATTERNS = [
  /结论(?:是|为|：|:)/,
  /已经完成|已完成|完成了|做完了/,
  /结果(?:是|为|如下|：|:)/,
  /原因是|因为/,
  /阻塞(?:在|点|：|:)|需要你(?:提供|确认|决定)|请(?:提供|确认|决定)/,
  /总结|综上|总之/,
  /\bconclusion\b|\bresult(?: is|:)\b|\bbecause\b|\bblocked by\b|\bsummary\b/i,
]

/** Whether text carries a recognizable final-delivery marker. */
export function deliversOutcome(text) {
  if (typeof text !== 'string' || text.trim() === '') return false
  return DELIVERY_MARKER_PATTERNS.some((pattern) => pattern.test(text))
}

/** A delivered answer: long, or carrying a conclusion/blocker marker. */
export function looksDelivered(text) {
  if (typeof text !== 'string') return false
  const compact = text.replace(/\s+/g, '')
  return compact.length >= 500 || deliversOutcome(text)
}

/** Whether text announces imminent action instead of delivering a final answer. */
export function promisesAction(text) {
  if (typeof text !== 'string' || text.trim() === '') return false
  if (looksDelivered(text)) return false
  return ACTION_PROMISE_PATTERNS.some((pattern) => pattern.test(text))
}

/**
 * Evidence for a no-tool, announcement-only turn end: the model spoke as if
 * work were about to happen, made zero tool calls in the whole turn, and then
 * stopped. A plain final answer does not match the promise patterns.
 */
export function announcementOnlyStop(agent) {
  return {
    toolCalls: turnToolCallCount(agent),
    text: lastVisibleText(agent),
  }
}

/** Whether the newest assistant step in the current turn carried no tool call. */
export function lastStepWasTextOnly(agent) {
  const nodes = agent?.session?.surface?.nodes
  if (!Array.isArray(nodes)) return false
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const event = agent.session.eventAt(nodes[index])
    if (event === undefined) continue
    if (event.type === 'assistant/message') return messageSignatures(event.data?.message).length === 0
    if (event.type === 'turn/start') break
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') break
  }
  return false
}

/**
 * Decide whether a text-only turn end is a premature stop, in one auditable
 * verdict. The todo list is only weak evidence — a stale list may mean the
 * model did the work but never updated it — so an open list yields a
 * `reconcile` verdict (the steering text asks for an accounting first), while
 * the list-free case needs the stronger signal of a whole turn with zero tool
 * calls that nevertheless announces imminent action.
 * @param {object} agent live agent (session surface + eventAt)
 * @returns {{ kind: 'none' } | { kind: 'reconcile', open: number } | { kind: 'announcement' }}
 */
export function prematureStop(agent) {
  if (!lastStepWasTextOnly(agent)) return { kind: 'none' }
  const { hasList, open } = openTodoCount(agent)
  if (hasList) return open > 0 ? { kind: 'reconcile', open } : { kind: 'none' }
  const { toolCalls, text } = announcementOnlyStop(agent)
  if (toolCalls === 0 && promisesAction(text)) return { kind: 'announcement' }
  return { kind: 'none' }
}
