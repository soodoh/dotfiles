import { expect, test } from 'claude-code/testing'

// Versions differ by provider here so a crossed id cannot pass.
const PICKER = {
  options: [
    { model: 'copilot/claude-opus-5.1' },
    { model: 'copilot/claude-sonnet-5.1' },
    { model: 'copilot/claude-haiku-5.1' },
    { model: 'copilot/gpt-6' },
    { model: 'claude-opus-5-2' },
    { model: 'claude-sonnet-5-2' },
    { model: 'claude-haiku-5-2' },
  ],
}
const COPILOT = {
  ANTHROPIC_DEFAULT_OPUS_MODEL: 'copilot/claude-opus-5.1',
  ANTHROPIC_DEFAULT_SONNET_MODEL: 'copilot/claude-sonnet-5.1',
  ANTHROPIC_DEFAULT_HAIKU_MODEL: 'copilot/claude-haiku-5.1',
}
const SUBSCRIPTION = {
  ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-2',
  ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-2',
  ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-5-2',
}

test('aliases follow each /model change', async ($, on) => {
  let model = ''
  const env: Record<string, string | undefined> = {}
  on('session.model', () => ({ value: model }))
  on('settings.read', () => ({ value: { modelPicker: PICKER } }))
  on('env.set', (_, e) => {
    env[e.name] = e.value
    return { value: {} }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))

  for (const [active, expected] of [
    ['copilot/claude-opus-5.1', COPILOT],
    ['claude-opus-5-2[1m]', SUBSCRIPTION],
    ['copilot/gpt-6', COPILOT],
  ] as const) {
    model = active
    await $.turn.start({ text: 'hi', turnId: active })
    expect(env).toEqual(expected)
  }
})

test('an endpoint with no picker rows keeps its own aliases', async ($, on) => {
  const written: string[] = []
  on('session.model', () => ({ value: 'claude-opus-5-2' }))
  on('settings.read', () => ({ value: { modelPicker: { options: [] } } }))
  on('env.set', (_, e) => {
    written.push(e.name)
    return { value: {} }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))

  await $.turn.start({ text: 'hi', turnId: 't' })
  expect(written).toEqual([])
})
