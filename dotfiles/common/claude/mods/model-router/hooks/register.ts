import type { Register } from 'claude-code'

// The Agent tool's `model` parameter takes only aliases. A prompt whose first
// line is `Model: <id>` runs on that exact id instead (any model the session's
// endpoint serves), with the directive removed from what the subagent reads.
const DIRECTIVE = /^Model:[ \t]*(\S+)[ \t]*\r?\n/

// Subagents and helper requests (Web Search runs on Haiku) resolve these
// aliases, so they follow the active model's provider rather than the profile's.
// The model picker supplies the ids: it lists each family for every provider.
// ccl's is empty, which leaves LLM Hub's own aliases alone.
const provider = (model: string) => model.slice(0, model.lastIndexOf('/') + 1)

function pickerModels(picker: unknown): string[] {
  const options = (picker as { options?: unknown } | null | undefined)?.options
  if (!Array.isArray(options)) return []
  return options.map(row => row?.model).filter(model => typeof model === 'string')
}

export const register: Register = on => {
  on('turn.start', async ($, e, next) => {
    // A subagent's turn must not move the aliases under the main loop's turn.
    if (e.agentId) return next(e)
    const active = provider(await $.session.model())
    const models = pickerModels(await $.settings.read({ key: 'modelPicker' }))
    const find = (family: string) =>
      models.find(model => model.startsWith(`${active}claude-${family}-`))
    const opus = find('opus')
    const sonnet = find('sonnet')
    const haiku = find('haiku')
    // $.env.set takes only literal names.
    if (opus) await $.env.set('ANTHROPIC_DEFAULT_OPUS_MODEL', opus)
    if (sonnet) await $.env.set('ANTHROPIC_DEFAULT_SONNET_MODEL', sonnet)
    if (haiku) await $.env.set('ANTHROPIC_DEFAULT_HAIKU_MODEL', haiku)
    return next(e)
  })

  on('agent.spawn', ($, e, next) => {
    // A resumed run keeps the model it started on; a fork always inherits.
    if (e.resume || e.fork) return next(e)
    const directive = DIRECTIVE.exec(e.prompt)
    if (!directive) return next(e)
    return next({
      ...e,
      model: directive[1],
      prompt: e.prompt.slice(directive[0].length),
    })
  })
}
