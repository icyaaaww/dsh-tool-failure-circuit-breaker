/** DeepSeek Harness guard for repeated identical failed tool calls. */

import Schema from '@deepseek-ai/schemastery'

export const name = 'tool-failure-circuit-breaker'

const DEFAULT_MAX_FAILURES = 2
const DEFAULT_ERROR_PREVIEW_CHARS = 300

/** Loader-visible configuration schema with deployment defaults. */
export const Config = Schema.object({
  maxFailures: Schema.number().default(DEFAULT_MAX_FAILURES),
  include: Schema.array(Schema.string()).default([]),
  exclude: Schema.array(Schema.string()).default([]),
  errorPreviewChars: Schema.number().default(DEFAULT_ERROR_PREVIEW_CHARS),
})

function sortJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value !== null && typeof value === 'object') {
    const sorted = {}
    for (const key of Object.keys(value).sort()) sorted[key] = sortJsonValue(value[key])
    return sorted
  }
  return value
}

function callKey(exec) {
  return JSON.stringify([exec.name, sortJsonValue(exec.arguments)])
}

function wildcardToRegExp(pattern) {
  const escaped = pattern.replace(/[|\\{}()[\]^$+?.]/g, String.raw`\$&`)
  return new RegExp(`^${escaped.replaceAll('*', '.*')}$`)
}

function positiveInteger(value, field) {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`tool-failure-circuit-breaker: \`${field}\` must be an integer >= 1`)
  }
  return value
}

function stringList(value, field) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error(`tool-failure-circuit-breaker: \`${field}\` must be an array of strings`)
  }
  return value
}

function preview(text, cap) {
  if (text.length <= cap) return text
  return `${text.slice(0, cap)}... (+${text.length - cap} more chars)`
}

/**
 * Install the per-agent failure circuit breaker.
 * @param {import('@deepseek-ai/cordis').Context} ctx Cordis plugin context.
 * @param {{maxFailures?: number, include?: string[], exclude?: string[], errorPreviewChars?: number}} [config]
 */
export function apply(ctx, config = {}) {
  const maxFailures = positiveInteger(config.maxFailures ?? DEFAULT_MAX_FAILURES, 'maxFailures')
  const errorPreviewChars = positiveInteger(
    config.errorPreviewChars ?? DEFAULT_ERROR_PREVIEW_CHARS,
    'errorPreviewChars',
  )
  const include = stringList(config.include ?? [], 'include').map(wildcardToRegExp)
  const exclude = stringList(config.exclude ?? [], 'exclude').map(wildcardToRegExp)
  const chains = new WeakMap()
  const deniedTokens = new Set()

  function tracked(toolName) {
    if (include.length > 0 && !include.some(pattern => pattern.test(toolName))) return false
    return !exclude.some(pattern => pattern.test(toolName))
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!exec.agent || !tracked(exec.name)) return next()
    const chain = chains.get(exec.agent)
    if (!chain || chain.key !== callKey(exec) || chain.count < maxFailures) return next()

    deniedTokens.add(exec.token)
    return {
      kind: 'deny',
      reason: `The identical ${exec.name} call already failed ${chain.count} consecutive times. `
        + `Last failure: ${preview(chain.lastError, errorPreviewChars)}. `
        + 'Change the arguments or approach, inspect external state, or ask the user instead of retrying unchanged.',
    }
  })

  ctx.on('tools/result', (exec, result) => {
    if (deniedTokens.delete(exec.token)) return
    if (!exec.agent || !tracked(exec.name)) return

    if (!result.isError) {
      chains.delete(exec.agent)
      return
    }

    const key = callKey(exec)
    const current = chains.get(exec.agent)
    chains.set(exec.agent, {
      key,
      count: current?.key === key ? current.count + 1 : 1,
      lastError: result.error.message,
    })
  })

  ctx.on('agent/pre-step', ({ agent, messages }, next) => {
    if (messages.some(message => message.source.kind === 'user')) chains.delete(agent)
    return next()
  })
}
