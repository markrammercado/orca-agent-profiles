import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

// No real Claude install in tests: one plugin with two sources.
main.io.pluginSources = () => new Map([['superpowers', new Set(['superpowers@claude-plugins-official', 'superpowers@synced'])]])

const profiles = JSON.stringify({
  'Software engineer': { claude: { disablePlugins: ['data@synced'], disableSkills: ['dataviz'] } }
})
const workspaces = [
  { id: 'w1', kind: 'folder', name: 'bot', path: '/tmp/ws/bot', branch: null, hostId: 'local' },
  { id: 'w2', kind: 'folder', name: 'remote', path: '/srv/x', branch: null, hostId: 'ssh:box' },
  { id: 'w3', kind: 'folder', name: 'plain', path: '/tmp/ws/plain', branch: null, hostId: null }
]
const launch = (agent: string, workspaceId: string | null, command = 'claude') => ({
  agent,
  workspaceId,
  workspaceKind: 'folder' as const,
  terminalId: 't1',
  command,
  env: {}
})
const mount = (mapping: Record<string, string>) =>
  mountWorker(main, {
    hooks: ['agent.launch.before'],
    host: mockHost({
      capabilities: ['settings:own', 'workspace:read'],
      settings: { profiles, workspaceProfiles: JSON.stringify(mapping) },
      results: { 'workspace.list': { workspaces, truncated: false } }
    })
  })

test('applies the mapped profile to claude by workspace path', async () => {
  const worker = await mount({ '/tmp/ws/bot': 'Software engineer' })
  const d = await worker.hooks.fire('agent.launch.before', launch('claude', 'w1', "claude 'fix it'"))
  assert.equal(d.kind, 'continue')
  if (d.kind !== 'continue') return
  assert.equal(
    d.event.command,
    `claude --settings '{"enabledPlugins":{"data@synced":false},"skillOverrides":{"dataviz":"off"}}' 'fix it'`
  )
  assert.equal(d.event.env.AGENT_PROFILE, 'Software engineer')
  await worker.deactivate()
})

test('leaves other agents, ssh, unmapped and --settings launches unchanged', async () => {
  const worker = await mount({ w1: 'Software engineer', w2: 'Software engineer' })
  for (const ev of [
    launch('codex', 'w1', 'codex'),
    launch('claude', 'w2'),
    launch('claude', 'w3'),
    launch('claude', null),
    launch('claude', 'w1', 'claude --settings /some/file.json'),
    launch('claude', 'w1', `claude --settings '{}' --settings '{}'`)
  ]) {
    assert.deepEqual(await worker.hooks.fire('agent.launch.before', ev), { kind: 'continue', event: ev })
  }
  await worker.deactivate()
})

test('bad JSON in settings passes the launch unchanged', async () => {
  const worker = await mountWorker(main, {
    hooks: ['agent.launch.before'],
    host: mockHost({
      capabilities: ['settings:own', 'workspace:read'],
      settings: { profiles: '{oops', workspaceProfiles: '{"w1":"x"}' },
      results: { 'workspace.list': { workspaces, truncated: false } }
    })
  })
  const ev = launch('claude', 'w1')
  assert.deepEqual(await worker.hooks.fire('agent.launch.before', ev), { kind: 'continue', event: ev })
  assert.ok(worker.logs.some((l) => l.includes('not valid JSON')))
  await worker.deactivate()
})

test('settings.write stores valid JSON for known keys only', async () => {
  const worker = await mount({})
  await worker.request('settings.write', { key: 'workspaceProfiles', value: '{"w1":"Software engineer"}' })
  assert.equal(((await worker.request('settings.read')) as Record<string, unknown>).workspaceProfiles, '{"w1":"Software engineer"}')
  await assert.rejects(worker.request('settings.write', { key: 'workspaceProfiles', value: '{bad' }))
  await assert.rejects(worker.request('settings.write', { key: 'other', value: '{}' }))
  await worker.deactivate()
})

test('a bare plugin name turns off every source of it', () => {
  const d = main.adapters.claude.launch({ disablePlugins: ['superpowers', 'x@y', 'missing'] }, { command: 'claude', env: {} })
  assert.equal(d?.command, `claude --settings '{"enabledPlugins":{"superpowers@claude-plugins-official":false,"superpowers@synced":false,"x@y":false},"skillOverrides":{}}'`)
})

test('an existing inline --settings is merged, since the last flag wins', () => {
  const d = main.adapters.claude.launch(
    { disablePlugins: ['x@y'], disableSkills: ['dataviz'] },
    { command: `claude --model opus --settings '{"fastMode":false,"enabledPlugins":{"a@b":false},"note":"it'\\''s"}' 'hi'`, env: {} }
  )
  assert.equal(
    d?.command,
    `claude --model opus --settings '{"fastMode":false,"enabledPlugins":{"a@b":false,"x@y":false},"note":"it'\\''s","skillOverrides":{"dataviz":"off"}}' 'hi'`
  )
  const eq = main.adapters.claude.launch({ disableSkills: ['s'] }, { command: `claude --settings='{"a":1}'`, env: {} })
  assert.equal(eq?.command, `claude --settings '{"a":1,"enabledPlugins":{},"skillOverrides":{"s":"off"}}'`)
})

test('MCP servers: added to the flag only when used, joined with an existing deny list, and read apart from the inventory', async () => {
  const rules = { disableMcpServers: ['claude.ai Example', 'docs', 'docs', ' '] }
  assert.equal(
    main.adapters.claude.launch(rules, { command: `claude --settings '{"deniedMcpServers":[{"serverName":"mine"}]}'`, env: {} })?.command,
    `claude --settings '{"deniedMcpServers":[{"serverName":"mine"},{"serverName":"claude.ai Example"},{"serverName":"docs"}],"enabledPlugins":{},"skillOverrides":{}}'`
  )
  const worker = await mount({})
  let scans = 0
  main.io.probeMcpServers = async () => (scans++, [{ name: 'docs', kind: 'user' }])
  assert.deepEqual(await worker.request('mcpServers', {}), { servers: [{ name: 'docs', kind: 'user' }] })
  await worker.request('mcpServers', {})
  assert.equal(scans, 1)
  main.io.probeMcpServers = async () => {
    throw new Error('no claude')
  }
  const failed = (await worker.request('mcpServers', { rescan: true })) as any
  assert.deepEqual(failed.servers, [])
  assert.ok(failed.error.includes('no claude'))
  await worker.deactivate()
})

test('inventory lists every source and skips @builtin', async () => {
  main.io.probeClaude = async () => ({ plugins: ['superpowers@synced', 'ponytail@ponytail', 'cc-plugin-verbs@builtin'], skills: ['b', 'a', 'a'] })
  main.io.claudeConfigDir = () => '/cfg'
  const worker = await mount({})
  const inv = (await worker.request('inventory', {})) as any
  assert.deepEqual(inv.plugins, [
    { name: 'ponytail', sources: ['ponytail@ponytail'] },
    { name: 'superpowers', sources: ['superpowers@claude-plugins-official', 'superpowers@synced'] }
  ])
  assert.deepEqual(inv.skills, ['a', 'b'])
  main.io.probeClaude = async () => {
    throw new Error('no claude')
  }
  const fallback = (await worker.request('inventory', { rescan: true })) as any
  assert.equal(fallback.skills.length, 0)
  assert.ok(String(fallback.error).includes('no claude'))
  await worker.deactivate()
})
