import assert from 'node:assert/strict'
import test from 'node:test'

import { apply } from '../index.js'

function harness(config) {
  const listeners = new Map()
  const ctx = {
    on(event, listener) {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
  }
  apply(ctx, config)

  return {
    result(exec, result) {
      listeners.get('tools/result')(exec, result)
    },
    pre(exec) {
      return listeners.get('tools/pre-execute')(exec, async () => ({ kind: 'allow' }))
    },
    userStep(agent) {
      return listeners.get('agent/pre-step')(
        { agent, messages: [{ source: { kind: 'user' } }] },
        async () => ({ kind: 'enter' }),
      )
    },
  }
}

let callNumber = 0

function execution(agent, name = 'web_fetch', args = { url: 'https://example.com' }) {
  callNumber += 1
  return { agent, name, arguments: args, token: Symbol(`call-${callNumber}`) }
}

function failure(message = 'connection refused') {
  return { isError: true, error: { message }, content: [] }
}

const success = { isError: false, value: null, content: [] }

test('blocks the next identical call after the configured failure threshold', async () => {
  const plugin = harness({ maxFailures: 2 })
  const agent = {}

  plugin.result(execution(agent), failure())
  plugin.result(execution(agent), failure('still refused'))

  const decision = await plugin.pre(execution(agent))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /failed 2 consecutive times/)
  assert.match(decision.reason, /still refused/)
})

test('does not count its own denial as another tool failure', async () => {
  const plugin = harness({ maxFailures: 1 })
  const agent = {}
  plugin.result(execution(agent), failure())

  const denied = execution(agent)
  assert.equal((await plugin.pre(denied)).kind, 'deny')
  plugin.result(denied, failure('policy denial'))

  const decision = await plugin.pre(execution(agent))
  assert.match(decision.reason, /failed 1 consecutive times/)
  assert.doesNotMatch(decision.reason, /policy denial/)
})

test('a success, changed arguments, or user message opens the circuit', async () => {
  const plugin = harness({ maxFailures: 1 })
  const agent = {}
  plugin.result(execution(agent), failure())

  assert.equal((await plugin.pre(execution(agent, 'web_fetch', { url: 'https://other.test' }))).kind, 'allow')
  plugin.result(execution(agent), success)
  assert.equal((await plugin.pre(execution(agent))).kind, 'allow')

  plugin.result(execution(agent), failure())
  await plugin.userStep(agent)
  assert.equal((await plugin.pre(execution(agent))).kind, 'allow')
})

test('canonicalizes object keys and isolates agent state', async () => {
  const plugin = harness({ maxFailures: 1 })
  const firstAgent = {}
  const secondAgent = {}
  plugin.result(execution(firstAgent, 'search', { query: 'x', limit: 5 }), failure())

  assert.equal((await plugin.pre(execution(firstAgent, 'search', { limit: 5, query: 'x' }))).kind, 'deny')
  assert.equal((await plugin.pre(execution(secondAgent, 'search', { limit: 5, query: 'x' }))).kind, 'allow')
})

test('include and exclude patterns control which tools participate', async () => {
  const plugin = harness({ maxFailures: 1, include: ['web_*'], exclude: ['web_poll'] })
  const agent = {}
  plugin.result(execution(agent, 'bash', {}), failure())
  assert.equal((await plugin.pre(execution(agent, 'bash', {}))).kind, 'allow')

  plugin.result(execution(agent, 'web_poll', {}), failure())
  assert.equal((await plugin.pre(execution(agent, 'web_poll', {}))).kind, 'allow')

  plugin.result(execution(agent, 'web_fetch', {}), failure())
  assert.equal((await plugin.pre(execution(agent, 'web_fetch', {}))).kind, 'deny')
})

test('rejects invalid configuration at plugin load', () => {
  assert.throws(() => harness({ maxFailures: 0 }), /maxFailures/)
  assert.throws(() => harness({ include: 'web_*' }), /include/)
  assert.throws(() => harness({ errorPreviewChars: 1.5 }), /errorPreviewChars/)
})
