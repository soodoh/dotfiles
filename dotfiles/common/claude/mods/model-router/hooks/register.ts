import type { Register } from 'claude-code'

// The Agent tool's `model` parameter takes only aliases. A prompt whose first
// line is `Model: <id>` runs on that exact id instead (any model the session's
// endpoint serves), with the directive removed from what the subagent reads.
const DIRECTIVE = /^Model:[ \t]*(\S+)[ \t]*\r?\n/

export const register: Register = on => {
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
