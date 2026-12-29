import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

const inventory = {
  configDir: '/cfg',
  plugins: [
    { name: 'data', sources: ['data@synced'] },
    { name: 'superpowers', sources: ['superpowers@claude-plugins-official', 'superpowers@synced'] }
  ],
  skills: ['dataviz', 'superpowers:brainstorming']
}
const mcpServers = {
  servers: [
    { name: 'claude.ai Docs', kind: 'claude.ai' },
    { name: 'mine', kind: 'user' },
    { name: 'plugin:data:warehouse', kind: 'plugin' },
    { name: 'plugin:superpowers:docs', kind: 'plugin', duplicate: true }
  ]
}
const ws = [
  { id: 'w1', name: 'Here', path: '/p/here' },
  { id: 'w2', name: 'Bot home', path: '/p/bot' },
  { id: 'w3', name: 'Helper Bot', path: '/b/helper-bot-2' }
]

const host = (settings: Record<string, string>) =>
  mockHost({
    capabilities: ['settings:own', 'workspace:read'],
    settings,
    requests: {
      inventory: () => inventory,
      mcpServers: () => mcpServers,
      workspaces: () => ({ workspaces: ws, currentId: 'w1' }),
      bots: () => [
        { folder: '/b/helper', name: 'Helper Bot', live: true },
        { folder: '/b/helper-bot', name: 'Helper Bot', live: false },
        { folder: '/b/helper-bot-2', name: 'Helper Bot', live: true },
        { folder: '/b/old-twin', name: 'Helper Bot', live: false }
      ],
      files: () => [
        { folder: '/p/here', profile: 'A' },
        { folder: '/b/broken', profile: null, error: '/b/broken/.claude/settings.local.json is not readable JSON, left alone' }
      ]
    }
  })
// Which rows show ✓ (turned off) in a table.
const offCells = (view: { find(q: { label: string }): { props: Record<string, unknown> } | null }, label: string) =>
  ((view.find({ label })?.props.rows ?? []) as { key: string; cells: { off: unknown } }[]).filter((r) => r.cells.off === true).map((r) => r.key)
const stored = (h: ReturnType<typeof host>, key: string) => JSON.parse(String(h.data().settings[key]))

test('creates a profile, turns off a plugin and a skill, assigns it to this workspace', async () => {
  const h = host({ profiles: '{}', workspaceProfiles: '{}' })
  const view = await mount(panel, { host: h })
  await view.type({ label: 'New profile name' }, 'Engineer')
  await view.press({ text: 'Create' })
  assert.deepEqual(stored(h, 'profiles'), { Engineer: { claude: { disablePlugins: [], disableSkills: [] } } })

  await view.selectRows({ label: 'Claude plugins' }, ['superpowers'])
  await view.toggle({ type: 'Collapsible', label: /Skills turned off/ })
  await view.selectRows({ label: 'Skills' }, ['dataviz'])
  assert.deepEqual(stored(h, 'profiles').Engineer.claude, { disablePlugins: ['superpowers'], disableSkills: ['dataviz'] })

  await view.select({ label: 'Profile for this workspace' }, 'Engineer')
  assert.deepEqual(stored(h, 'workspaceProfiles'), { w1: 'Engineer' })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('deleting a profile drops its workspace mappings; a path mapping is shown as the current one', async () => {
  const h = host({
    profiles: JSON.stringify({ A: { claude: { disablePlugins: ['data@synced'] } }, B: {} }),
    workspaceProfiles: JSON.stringify({ '/p/here': 'A', w2: 'B' })
  })
  const view = await mount(panel, { host: h })
  assert.equal(view.valueOf({ label: 'Profile for this workspace' }), 'A')
  assert.deepEqual(offCells(view, 'Claude plugins'), ['data'])
  await view.press({ label: 'Delete profile A' })
  assert.deepEqual(Object.keys(stored(h, 'profiles')), ['A', 'B']) // asks first
  await view.press({ text: 'Delete' })
  assert.deepEqual(Object.keys(stored(h, 'profiles')), ['B'])
  assert.deepEqual(stored(h, 'workspaceProfiles'), { w2: 'B' })
  await view.unmount()
})

test('invalid settings JSON is shown and never overwritten', async () => {
  const h = host({ profiles: '{oops', workspaceProfiles: '{}' })
  const view = await mount(panel, { host: h })
  assert.ok(view.summary().join('\n').includes('not valid JSON'))
  assert.equal(h.data().settings.profiles, '{oops')
  await view.unmount()
})

test('assigns a profile to a bot by its folder, shows file errors, and delete drops the bot mapping', async () => {
  const h = host({ profiles: JSON.stringify({ A: {} }), workspaceProfiles: '{}', botProfiles: '{}' })
  const view = await mount(panel, { host: h })
  await view.select({ label: 'Profile for Helper Bot (b/helper)' }, 'A')
  assert.deepEqual(stored(h, 'botProfiles'), { '/b/helper': 'A' })
  assert.ok(view.summary().includes('Callout danger "broken · b/broken"'))
  await view.press({ label: 'Delete profile A' })
  await view.press({ text: 'Delete' })
  assert.deepEqual(stored(h, 'botProfiles'), {})
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('plain clicks turn off several plugins and skills, a second click turns one on again, and it survives rescan', async () => {
  const h = host({ profiles: '{}', workspaceProfiles: '{}' })
  const view = await mount(panel, { host: h })
  await view.type({ label: 'New profile name' }, 'Several')
  await view.press({ text: 'Create' })
  // Orca's Table reports one key per plain click: that is what the owner's clicks sent.
  await view.selectRows({ label: 'Claude plugins' }, ['data'])
  await view.selectRows({ label: 'Claude plugins' }, ['superpowers'])
  assert.deepEqual(stored(h, 'profiles').Several.claude.disablePlugins, ['data', 'superpowers'])
  assert.deepEqual(offCells(view, 'Claude plugins'), ['data', 'superpowers'])
  assert.ok(view.find({ type: 'Collapsible', label: /Claude plugins turned off \(2\)/ }))
  await view.selectRows({ label: 'Claude plugins' }, ['data'])
  assert.deepEqual(stored(h, 'profiles').Several.claude.disablePlugins, ['superpowers'])

  await view.toggle({ type: 'Collapsible', label: /Skills turned off/ })
  await view.selectRows({ label: 'Skills' }, ['dataviz'])
  await view.selectRows({ label: 'Skills' }, ['superpowers:brainstorming'])
  assert.deepEqual(stored(h, 'profiles').Several.claude.disableSkills, ['dataviz', 'superpowers:brainstorming'])
  // An empty report (Cmd-click on the row Orca still shows selected) changes nothing.
  await view.selectRows({ label: 'Skills' }, [])
  await view.press({ text: 'Rescan installed' })
  assert.deepEqual(offCells(view, 'Skills'), ['dataviz', 'superpowers:brainstorming'])
  assert.deepEqual(offCells(view, 'Claude plugins'), ['superpowers'])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a deleted bot is listed apart only while mapped, and its mapping is removed with one press', async () => {
  const h = host({
    profiles: JSON.stringify({ 'Software engineer': {} }),
    workspaceProfiles: '{}',
    botProfiles: JSON.stringify({ '/b/helper-bot': 'Software engineer', '/b/helper-bot-2': 'Software engineer' })
  })
  const view = await mount(panel, { host: h })

  // Only the live copy has a select; the unmapped deleted twin is not shown at all.
  assert.ok(view.find({ label: 'Profile for Helper Bot (b/helper-bot-2)' }))
  assert.equal(view.find({ label: 'Profile for Helper Bot (b/helper-bot)' }), null)
  assert.equal(view.find({ label: 'Remove profile from b/old-twin' }), null)
  assert.ok(view.summary().join('\n').includes('Bots no longer in Orca'))
  await view.press({ label: 'Remove profile from b/helper-bot' })
  assert.deepEqual(stored(h, 'botProfiles'), { '/b/helper-bot-2': 'Software engineer' })
  assert.ok(!view.summary().join('\n').includes('Bots no longer in Orca'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('same-name live bots are marked; profile files show the bot name and the end of the path', async () => {
  const h = mockHost({
    capabilities: ['settings:own', 'workspace:read'],
    settings: { profiles: '{"A":{}}', workspaceProfiles: '{}', botProfiles: '{}' },
    requests: {
      inventory: () => inventory,
      mcpServers: () => mcpServers,
      workspaces: () => ({ workspaces: ws, currentId: 'w1' }),
      bots: () => [
        { folder: '/b/twin', name: 'Twin', live: null },
        { folder: '/b/twin-2', name: 'Twin', live: null }
      ],
      files: () => [{ folder: '/b/twin-2', profile: 'A' }, { folder: '/p/here', profile: 'A' }]
    }
  })
  const view = await mount(panel, { host: h })
  assert.ok(view.find({ text: 'same name' }))
  assert.ok(view.find({ text: 'b/twin-2' }))
  assert.ok(view.find({ text: 'Here' })) // a workspace folder gets its workspace name
  assert.ok(view.summary().join('\n').includes('could not be asked'))
  await view.unmount()
})

test('a bot home mapped as a workspace shows that profile in the Bots card', async () => {
  const view = await mount(panel, { host: host({ profiles: '{"X":{}}', workspaceProfiles: '{"w3":"X"}', botProfiles: '{}' }) })
  assert.ok(view.find({ text: 'b/helper-bot-2 · workspace profile: X' }))
  await view.unmount()
})

test('MCP servers toggle with plain clicks; servers of an off plugin show as off through it', async () => {
  // A profile from before MCP support: no disableMcpServers key.
  const h = host({ profiles: JSON.stringify({ Old: { claude: { disablePlugins: ['data@synced'], disableSkills: [] } } }), workspaceProfiles: '{}' })
  const view = await mount(panel, { host: h })
  const table = { label: 'MCP servers' }
  const kinds = () => Object.fromEntries((view.find(table)!.props.rows as any[]).map((r) => [r.key, r.cells.kind]))
  await view.toggle({ type: 'Collapsible', label: /MCP servers turned off \(1\)/ })
  assert.deepEqual(offCells(view, 'MCP servers'), ['plugin:data:warehouse'])
  assert.equal(kinds()['plugin:data:warehouse'], 'plugin, off with plugin data')
  assert.equal(kinds()['plugin:superpowers:docs'], 'plugin (duplicate)')
  await view.selectRows(table, ['plugin:data:warehouse']) // off through the plugin: nothing to toggle
  assert.equal(stored(h, 'profiles').Old.claude.disableMcpServers, undefined)

  await view.selectRows(table, ['claude.ai Docs'])
  await view.selectRows(table, ['mine'])
  assert.deepEqual(stored(h, 'profiles').Old.claude, { disablePlugins: ['data@synced'], disableSkills: [], disableMcpServers: ['claude.ai Docs', 'mine'] })
  assert.ok(view.find({ type: 'Collapsible', label: /MCP servers turned off \(3\)/ }))
  await view.selectRows(table, ['mine'])
  assert.deepEqual(stored(h, 'profiles').Old.claude.disableMcpServers, ['claude.ai Docs'])

  await view.type({ label: 'Filter MCP servers' }, 'plugin')
  assert.deepEqual(view.rowsOf(table), ['plugin:data:warehouse', 'plugin:superpowers:docs'])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('an MCP server of the profile that is not found here can still be turned on again', async () => {
  const h = host({ profiles: JSON.stringify({ A: { claude: { disableMcpServers: ['elsewhere'] } } }), workspaceProfiles: '{}' })
  const view = await mount(panel, { host: h })
  await view.toggle({ type: 'Collapsible', label: /MCP servers turned off \(1\)/ })
  await view.selectRows({ label: 'MCP servers' }, ['elsewhere'])
  assert.deepEqual(stored(h, 'profiles').A.claude.disableMcpServers, [])
  await view.unmount()
})
