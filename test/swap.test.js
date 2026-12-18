/**
 * Real-session swap.
 *
 * This is the acceptance criterion in miniature: build a genuine
 * `@deepseek-ai/dsh-session-store` Session over real `Session` data, let the
 * engine summarize a span in the background, then commit it through the
 * inherited `compactRegion` transaction and assert that
 *
 * - the durable log gained the compaction events,
 * - the surface now derives `system + checkpoint + retained tail`,
 * - the retained tail is the most recent turn verbatim, and
 * - the swap cost **zero** additional model calls.
 *
 * Since DSH 0.2.3 the Session classes moved out of `@deepseek-ai/dsh-session`
 * into `@deepseek-ai/dsh-session-store`, and a Session is constructed from
 * `SessionData` rather than from a raw event array. This file therefore builds
 * `checkSessionLog()` output, wraps it in `ArraySessionData`, and hands that to
 * `Session.fromData()`. The two states the transaction reads — the routed
 * request header and the tool history — come from a stub `sessionData` service;
 * everything else (surface replay, `compaction/*` appends, replacement
 * messages) is the real implementation.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'

import { BackgroundCompactionEngine } from '../src/host/engine.js'
import { selectRange } from '../src/host/range.js'

const HOME = mkdtempSync(join(tmpdir(), 'dsh-bgc-swap-'))
process.env.DSH_HOME = HOME
after(() => rmSync(HOME, { recursive: true, force: true }))

/** The routed request header every request in this file is measured under. */
const REQUEST_HEADER = Object.freeze({
  config: Object.freeze({ provider: 'deepseek', model: 'm', maxTokens: 65_536 }),
})

/**
 * The empty tool-history state.
 *
 * `Session.toolHistory()` runs the real `snapshotToolHistory()` fold over
 * whatever the state holds; an empty pool with no active declarations is the
 * state a tool-less session legitimately carries, so the real fold returns an
 * empty history without needing the private state factory.
 */
const EMPTY_TOOL_HISTORY = Object.freeze({
  pool: [],
  headers: undefined,
  declared: {},
  active: [],
  available: [],
  baselineSeq: undefined,
  history: { tools: [], updates: [] },
})

/**
 * A `sessionData` service that serves the two states this transaction reads.
 *
 * The real service folds registered state definitions out of the log; this one
 * answers the same accessors with the fixed values a tool-less session would
 * have produced, which keeps `Session` itself real.
 */
class StubSessionData extends SessionDataService {
  /**
   * @param {object} _data - session data being read.
   * @param {string} key - registered state key.
   * @returns {object} state entry.
   */
  getState(_data, key) {
    if (key === 'requestHeader') return { value: REQUEST_HEADER, meta: {} }
    if (key === 'toolHistory') return { value: EMPTY_TOOL_HISTORY, meta: {} }
    return { value: null, meta: {} }
  }
}

/**
 * Build a real session: system prompt, one complete turn, and a pending prompt.
 * @returns {object} real Session.
 */
function buildSession() {
  const now = Date.now()
  const system = createSystemMessage('You are a coding agent.')
  const first = createUserMessage({ content: [{ type: 'text', text: 'turn one' }], source: { kind: 'user' } })
  const answer = createAssistantMessage({
    content: [{ type: 'text', text: 'answer one' }],
    source: { provider: 'deepseek', model: 'm' },
  })
  const second = createUserMessage({ content: [{ type: 'text', text: 'turn two' }], source: { kind: 'user' } })

  let seq = 0
  const event = (type, data, surface = false) => ({
    seq: seq++,
    time: now,
    type,
    data,
    ...(surface ? { surfaceOp: 'append' } : {}),
  })
  const events = [
    event('system/message', { message: system }, true),
    event('turn/start', { turn: 1 }),
    event('step/start', { turn: 1, step: 1 }),
    event('request/header', { header: REQUEST_HEADER, reason: 'initial' }),
    event('user/message', first, true),
    event('assistant/message', { message: answer, turn: 1, step: 1, stream: [] }, true),
    event('step/end', { turn: 1, step: 1 }),
    event('step/start', { turn: 1, step: 2 }),
    event('user/message', second, true),
  ]
  const id = SessionId('swap-session')
  const log = checkSessionLog(
    id,
    {
      version: 4,
      id,
      createdAt: now,
      isSeeded: false,
      cwd: process.cwd(),
      delegationDepth: 0,
    },
    events,
    0,
    'detached',
  )
  const ctx = new Context()
  const data = new ArraySessionData(log, new StubSessionData(ctx))
  return Session.fromData(data, { mode: 'create' })
}

/**
 * Build a Cordis app with stubbed model dependencies.
 * @param {object[]} calls - receives every stream request.
 * @returns {object} application context.
 */
function application(calls) {
  const app = new Context()
  app.provide('llm', {
    async resolveModelInfo() {
      return { context: { contextWindow: 200_000 }, defaultMaxTokens: 65_536 }
    },
    async *stream(request) {
      calls.push(request)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'condensed history' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'condensed history' } }
      yield { type: 'usage', usage: { inputTokens: 900, outputTokens: 12 } }
    },
  })
  app.provide('tokenMeter', {
    measure: (session) => ({
      totalTokens: session.surface.nodes.length * 1000,
      surfaceTokens: session.surface.nodes.length * 1000,
      nodes: session.surface.nodes.map((seq) => ({ seq, tokens: 1000, heuristicTokens: 1000 })),
    }),
    estimateMessage: () => 100,
  })
  app.provide('sessions', { async flush() {} })
  app.provide('sessionProjections', {
    register: async () => ({ stateOf: () => undefined, dispose: async () => {} }),
  })
  return app
}

test('a background summary is committed with zero model calls', async () => {
  const session = buildSession()
  const calls = []
  const engine = new BackgroundCompactionEngine(application(calls), {})
  const agent = { session, options: { provider: 'deepseek', model: 'm' } }
  const spec = { thresholdTokens: 3000 }
  const background = { tailRatio: 0.9, minShadowedRatio: 0.1 }

  const range = selectRange(session, engine.ctx.tokenMeter.measure(session), spec, background)
  assert.equal('skip' in range, false, 'range selection must find a span')
  assert.deepEqual(range.seqs, [4, 5], 'span covers the completed turn only')
  assert.equal(range.tailTokens, 1000, 'the pending prompt stays verbatim')

  const held = engine.startGeneration(agent, range, 'auto', spec)
  await Promise.all([...engine.pending])
  assert.equal(held.state, 'ready')
  assert.equal(calls.length, 1, 'one background call')

  const result = await engine.compactRegion(range.start, range.end, agent)
  assert.equal(calls.length, 1, 'the swap must not call the model again')
  assert.equal(result.shadowedRange.start, 4)
  assert.equal(result.shadowedRange.end, 5)

  const types = session.snapshotEvents().map((event) => event.type)
  assert.ok(types.includes('compaction/start'))
  assert.ok(types.includes('compaction/summary'))
  assert.ok(types.includes('compaction/end'))

  const derived = session.deriveMessages()
  assert.deepEqual(
    derived.map((message) => message.role),
    ['system', 'user', 'user'],
  )
  assert.match(derived[1].content[0].text, /automatically generated checkpoint/)
  assert.equal(derived[2].content[0].text, 'turn two', 'the most recent turn survives verbatim')
  assert.equal(session.surface.nodes.length, 3, 'system + checkpoint + tail')
})

test('the swap refuses a span whose summary no longer matches', async () => {
  const session = buildSession()
  const calls = []
  const engine = new BackgroundCompactionEngine(application(calls), {})
  const agent = { session, options: { provider: 'deepseek', model: 'm' } }
  const spec = { thresholdTokens: 3000 }
  const background = { tailRatio: 0.9, minShadowedRatio: 0.1 }
  const range = selectRange(session, engine.ctx.tokenMeter.measure(session), spec, background)
  engine.startGeneration(agent, range, 'auto', spec)
  await Promise.all([...engine.pending])

  // Rewrite the held fingerprint: the engine must then summarize for real.
  const held = engine.held.get(session.id)
  held.fingerprint = 'stale'
  await engine.compactRegion(range.start, range.end, agent)
  assert.equal(calls.length, 2, 'a stale held falls back to a real summarization call')
})

test('a ready summary is still swapped on a model-switch step', async () => {
  // Pinned behaviour, not an aspiration: during `agent/pre-step` the session's
  // logged request header is still the previous route (the switch travels as
  // `modelSelection`), so `routedTarget(session)` equals the held summary's
  // target and the swap commits. A held summary is only dropped by the
  // routed-target rule once the logged route has actually moved.
  const session = buildSession()
  const calls = []
  const app = application(calls)
  const engine = new BackgroundCompactionEngine(app, {})
  const agent = { session, options: { provider: 'deepseek', model: 'm' } }
  const spec = { thresholdTokens: 3000, retainTokens: 200 }
  const background = { tailRatio: 0.9, minShadowedRatio: 0.1 }
  const range = selectRange(session, engine.ctx.tokenMeter.measure(session), spec, background)
  engine.startGeneration(agent, range, 'auto', spec)
  await Promise.all([...engine.pending])
  assert.equal(calls.length, 1, 'one background call')

  const decision = await app.waterfall(
    'agent/pre-step',
    {
      agent,
      signal: new AbortController().signal,
      modelSelection: { provider: 'deepseek', model: 'm2' },
    },
    () => ({ kind: 'enter', messages: [] }),
  )
  assert.equal(decision.kind, 'enter')
  assert.equal(calls.length, 1, 'the swap reused the held summary; no new model call')
  assert.equal(engine.held.get(session.id), undefined)
  assert.ok(
    session.snapshotEvents().some((event) => event.type === 'compaction/summary'),
    'the held summary was committed',
  )
  assert.deepEqual(session.deriveMessages().map((message) => message.role), ['system', 'user', 'user'])
})

test('a prune that resolves the threshold prevents the swap at the next step', async () => {
  const session = buildSession()
  const calls = []
  const app = application(calls)
  const state = { total: 80_000 }
  app.get('tokenMeter').measure = (target) => ({
    totalTokens: state.total,
    surfaceTokens: state.total,
    nodes: target.surface.nodes.map((seq) => ({ seq, tokens: 1000, heuristicTokens: 1000 })),
  })
  const pruned = []
  app.provide('agentPresets', {
    serviceFor: (_agent, name) =>
      name === 'toolResultPruner'
        ? {
            pruneSession(target) {
              pruned.push(target)
              state.total = 30_000
              return { pruned: [{ originalSeq: 5, replacementSeq: 99 }], charsRemoved: 1000 }
            },
          }
        : undefined,
  })
  const engine = new BackgroundCompactionEngine(app, {})
  const agent = { session, options: { provider: 'deepseek', model: 'm' } }
  const spec = { thresholdTokens: 3000, retainTokens: 200 }
  const background = { tailRatio: 0.9, minShadowedRatio: 0.1 }
  const range = selectRange(session, engine.ctx.tokenMeter.measure(session), spec, background)
  engine.startGeneration(agent, range, 'auto', spec)
  await Promise.all([...engine.pending])
  assert.equal(engine.held.get(session.id)?.state, 'ready')

  await app.waterfall(
    'agent/pre-step',
    { agent, signal: new AbortController().signal, modelSelection: { provider: 'deepseek', model: 'm' } },
    () => ({ kind: 'enter', messages: [] }),
  )
  assert.equal(pruned.length, 1, 'the preset-scoped pruner ran at pressure')
  assert.equal(engine.held.get(session.id), undefined, 'the held summary was dropped')
  assert.equal(calls.length, 1, 'no summary model call')
  assert.equal(
    session.snapshotEvents().some((event) => event.type === 'compaction/summary'),
    false,
    'no compaction was committed',
  )
  assert.equal(session.surface.nodes.length, 4, 'the surface was left to the prune')
})

test('a prune that leaves the context over the threshold still lets the swap commit', async () => {
  const session = buildSession()
  const calls = []
  const app = application(calls)
  const state = { total: 80_000 }
  app.get('tokenMeter').measure = (target) => ({
    totalTokens: state.total,
    surfaceTokens: state.total,
    nodes: target.surface.nodes.map((seq) => ({ seq, tokens: 1000, heuristicTokens: 1000 })),
  })
  const pruned = []
  app.provide('agentPresets', {
    serviceFor: (_agent, name) =>
      name === 'toolResultPruner'
        ? {
            pruneSession(target) {
              pruned.push(target)
              state.total = 70_000
              return { pruned: [{ originalSeq: 2, replacementSeq: 99 }], charsRemoved: 1000 }
            },
          }
        : undefined,
  })
  const engine = new BackgroundCompactionEngine(app, {})
  const agent = { session, options: { provider: 'deepseek', model: 'm' } }
  const spec = { thresholdTokens: 3000, retainTokens: 200 }
  const background = { tailRatio: 0.9, minShadowedRatio: 0.1 }
  const range = selectRange(session, engine.ctx.tokenMeter.measure(session), spec, background)
  engine.startGeneration(agent, range, 'auto', spec)
  await Promise.all([...engine.pending])

  await app.waterfall(
    'agent/pre-step',
    { agent, signal: new AbortController().signal, modelSelection: { provider: 'deepseek', model: 'm' } },
    () => ({ kind: 'enter', messages: [] }),
  )
  assert.equal(pruned.length, 1, 'the prune ran first')
  assert.equal(calls.length, 1, 'the swap still cost no model call')
  assert.ok(
    session.snapshotEvents().some((event) => event.type === 'compaction/summary'),
    'the held summary was committed after the prune left the context over the threshold',
  )
  assert.equal(session.surface.nodes.length, 3, 'system + checkpoint + retained tail')
})
