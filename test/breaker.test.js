/**
 * Circuit breaker scope: failures belong to the summarization route
 * (`provider/model`), not to the process. One route that is throttled or down
 * must not silence background compaction for sessions whose conversation uses
 * another route, and a success on one route closes only that route's breaker.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

import { Context } from '@deepseek-ai/cordis'

import { BackgroundCompactionEngine } from '../src/host/engine.js'
import { events, makeSession } from './helpers.js'

const HOME = mkdtempSync(join(tmpdir(), 'dsh-bgc-breaker-'))
process.env.DSH_HOME = HOME
after(() => rmSync(HOME, { recursive: true, force: true }))

/**
 * Build a stubbed Cordis application.
 * @param {{streamError?: Error}} [options] - stub behaviour.
 * @returns {{app: object, calls: object[]}} application and recorded calls.
 */
function application(options = {}) {
  const app = new Context()
  const calls = []
  app.provide('llm', {
    async resolveModelInfo() {
      return { context: { contextWindow: 200_000 }, defaultMaxTokens: 65_536 }
    },
    async *stream(request) {
      calls.push(request)
      if (options.streamError !== undefined) throw options.streamError
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'condensed history' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'condensed history' } }
      yield { type: 'usage', usage: { inputTokens: 900, outputTokens: 12 } }
    },
  })
  app.provide('tokenMeter', {
    measure: () => ({ totalTokens: 0, surfaceTokens: 0, nodes: [] }),
    estimateMessage: () => 100,
  })
  app.provide('sessions', { async flush() {} })
  app.provide('sessionProjections', {
    register: async () => ({ stateOf: () => undefined, dispose: async () => {} }),
  })
  return { app, calls }
}

/**
 * Build a one-turn fake session for one model.
 * @param {string} model - routed model of the session header.
 * @returns {object} fake session.
 */
function session(model) {
  return makeSession({
    events: [
      events.system(0, 'sys'),
      events.user(1, 'turn 1'),
      events.assistant(2, 'answer 1'),
      events.user(3, 'turn 2'),
    ],
    model,
  })
}

/**
 * Build a fake agent for one session.
 * @param {object} sessionValue - fake session.
 * @param {string} model - agent model.
 * @returns {object} fake agent.
 */
function agentFor(sessionValue, model) {
  return { session: sessionValue, options: { provider: 'deepseek', model } }
}

const RANGE = Object.freeze({ start: 1, end: 2, seqs: [1, 2], shadowedTokens: 500, tailTokens: 100 })
const SPEC = Object.freeze({ thresholdTokens: 1000 })

/**
 * Run one case against a private `DSH_HOME` so settings files never leak.
 * @param {(home: string) => Promise<void>} body - case body.
 */
async function withHome(body) {
  const previous = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'dsh-bgc-breaker-case-'))
  process.env.DSH_HOME = home
  try {
    await body(home)
  } finally {
    process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}

test('a failure on one route does not open the breaker for another route', async () => {
  const { app } = application({ streamError: new Error('provider down') })
  const engine = new BackgroundCompactionEngine(app, {})
  const a = session('model-a')
  const b = session('model-b')

  engine.startGeneration(agentFor(a, 'model-a'), RANGE, 'auto', SPEC)
  await Promise.all([...engine.pending])
  engine.startGeneration(agentFor(a, 'model-a'), RANGE, 'auto', SPEC)
  await Promise.all([...engine.pending])
  assert.equal(engine.breakers.get('deepseek/model-a')?.failures, 2)
  assert.equal(engine.breakers.get('deepseek/model-b'), undefined, 'route B has never failed')

  const state = { total: 60_000 }
  app.get('tokenMeter').measure = (target) => ({
    totalTokens: state.total,
    surfaceTokens: state.total,
    nodes: target.surface.nodes.map((seq) => ({ seq, tokens: 15_000 })),
  })
  const signal = new AbortController().signal
  const next = () => ({ kind: 'enter', messages: [] })

  // Route A's breaker is open: the step is refused before a generation starts.
  engine.lastRequestAt.set(a.id, Date.now())
  await app.waterfall(
    'agent/pre-step',
    { agent: agentFor(a, 'model-a'), signal, modelSelection: { provider: 'deepseek', model: 'model-a' } },
    next,
  )
  assert.equal(engine.held.get(a.id), undefined)
  assert.equal(engine.skipReasons.get(a.id), 'circuit-open')

  // Route B is independent and still starts.
  engine.lastRequestAt.set(b.id, Date.now())
  await app.waterfall(
    'agent/pre-step',
    { agent: agentFor(b, 'model-b'), signal, modelSelection: { provider: 'deepseek', model: 'model-b' } },
    next,
  )
  assert.ok(engine.held.get(b.id) !== undefined, 'route B is not blocked by route A')
  await Promise.all([...engine.pending])
})

test('a successful generation closes only its own route breaker', async () => {
  const { app } = application()
  const engine = new BackgroundCompactionEngine(app, {})
  const a = session('model-a')
  engine.breakers.set('deepseek/model-a', { failures: 2, lastFailureAt: 1 })
  engine.breakers.set('deepseek/model-b', { failures: 2, lastFailureAt: 1 })

  engine.startGeneration(agentFor(a, 'model-a'), RANGE, 'auto', SPEC)
  await Promise.all([...engine.pending])
  assert.equal(engine.breakers.get('deepseek/model-a'), undefined)
  assert.equal(engine.breakers.get('deepseek/model-b')?.failures, 2, 'another route is untouched')
})

test('an explicit summarization model owns the breaker key', async () => {
  const { app } = application({ streamError: new Error('down') })
  const engine = new BackgroundCompactionEngine(app, {
    summarizationProvider: 'openai',
    summarizationModel: 'gpt-x',
  })
  const a = session('model-a')
  engine.startGeneration(agentFor(a, 'model-a'), RANGE, 'auto', SPEC)
  await Promise.all([...engine.pending])
  assert.equal(engine.breakers.get('openai/gpt-x')?.failures, 1)
  assert.equal(engine.breakers.get('deepseek/model-a'), undefined)
})

test('changing the summarization model resets the breakers', async () => {
  await withHome(async () => {
    const { app } = application()
    const engine = new BackgroundCompactionEngine(app, {})
    engine.breakers.set('deepseek/deepseek-v4', { failures: 2, lastFailureAt: 1 })
    await engine.settingsStore.update({ summarizationModel: { provider: 'openai', model: 'gpt-x' } })
    assert.equal(engine.breakers.size, 0, 'a new summarization route starts with a closed breaker')
  })
})