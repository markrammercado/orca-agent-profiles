// Real files in throwaway folders under TMPDIR, removed at the end of each test.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { applyFolder, settingsFile } from './files'
import { probeMcpServers } from './inventory'
import * as main from './worker'

main.io.pluginSources = () => new Map([['superpowers', new Set(['superpowers@claude-plugins-official', 'superpowers@synced'])]])
const tmp = () => mkdtempSync(`${process.env.TMPDIR || '/tmp/'}agent-profiles-test-`)
const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'))
const want = { profile: 'A', keys: { enabledPlugins: { 'x@y': false, 'a@b': false }, skillOverrides: { dataviz: 'off' } } }

test('merges into an existing file and takes back exactly its own entries', () => {
  const dir = tmp()
  try {
    mkdirSync(`${dir}/.claude`)
    const original = { permissions: { allow: ['Bash(ls)'] }, enabledPlugins: { 'x@y': true, 'keep@me': false } }
    writeFileSync(settingsFile(dir), JSON.stringify(original))
    const r = applyFolder(dir, undefined, want)
    assert.equal(r.error, undefined)
    assert.deepEqual(readJson(settingsFile(dir)), {
      permissions: { allow: ['Bash(ls)'] },
      enabledPlugins: { 'x@y': false, 'keep@me': false, 'a@b': false },
      skillOverrides: { dataviz: 'off' }
    })
    assert.deepEqual(r.record?.keys.enabledPlugins.prev, { 'x@y': true })
    // Profile changes: old entries go, new ones come, the owner's stay.
    const r2 = applyFolder(dir, r.record, { profile: 'B', keys: { enabledPlugins: { 'z@w': false }, skillOverrides: {} } })
    assert.deepEqual(readJson(settingsFile(dir)), { permissions: { allow: ['Bash(ls)'] }, enabledPlugins: { 'x@y': true, 'keep@me': false, 'z@w': false } })
    // Mapping removed: back to the owner's file.
    const r3 = applyFolder(dir, r2.record, undefined)
    assert.equal(r3.record, undefined)
    assert.deepEqual(readJson(settingsFile(dir)), original)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a file the plugin created is removed when nothing else is in it', () => {
  const dir = tmp()
  try {
    const r = applyFolder(dir, undefined, want)
    assert.ok(r.record?.createdFile)
    assert.deepEqual(readJson(settingsFile(dir)).skillOverrides, { dataviz: 'off' })
    applyFolder(dir, r.record, undefined)
    assert.equal(existsSync(settingsFile(dir)), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an unreadable file is left alone and reported', () => {
  const dir = tmp()
  try {
    mkdirSync(`${dir}/.claude`)
    writeFileSync(settingsFile(dir), '{oops')
    const r = applyFolder(dir, undefined, want)
    assert.ok(r.error?.includes('left alone'))
    assert.equal(readFileSync(settingsFile(dir), 'utf8'), '{oops')
    writeFileSync(settingsFile(dir), '{"enabledPlugins": []}')
    assert.ok(applyFolder(dir, undefined, want).error?.includes('not an object'))
    assert.ok(applyFolder(`${dir}/missing`, undefined, want).error?.includes('does not exist'))
    assert.equal(existsSync(`${dir}/missing`), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('adds the file to .git/info/exclude of a checkout and of a worktree, once', () => {
  const dir = tmp()
  try {
    mkdirSync(`${dir}/repo/.git/worktrees/wt`, { recursive: true })
    mkdirSync(`${dir}/wt`)
    writeFileSync(`${dir}/wt/.git`, `gitdir: ${dir}/repo/.git/worktrees/wt\n`)
    writeFileSync(`${dir}/repo/.git/worktrees/wt/commondir`, '../..\n')
    applyFolder(`${dir}/wt`, undefined, want)
    applyFolder(`${dir}/repo`, undefined, want)
    const exclude = readFileSync(`${dir}/repo/.git/worktrees/wt/../../info/exclude`, 'utf8')
    assert.equal(exclude.split('\n').filter((l) => l === '.claude/settings.local.json').length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a real git worktree: the line lands in the main repo exclude and git status stays clean', () => {
  const dir = tmp()
  try {
    const git = (...args: string[]) => String(execFileSync('git', args, { cwd: `${dir}/repo`, stdio: ['ignore', 'pipe', 'ignore'] }))
    mkdirSync(`${dir}/repo`)
    git('init', '-q')
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init')
    git('worktree', 'add', '-q', `${dir}/wt`)
    applyFolder(`${dir}/wt`, undefined, want)
    assert.ok(readFileSync(`${dir}/repo/.git/info/exclude`, 'utf8').includes('.claude/settings.local.json'))
    assert.equal(String(execFileSync('git', ['status', '--porcelain'], { cwd: `${dir}/wt` })).trim(), '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('worker writes bot and workspace files, skips the terminal flag there, maps new worktrees', async () => {
  const dir = tmp()
  try {
    mkdirSync(`${dir}/bots/helper`, { recursive: true })
    writeFileSync(`${dir}/bots/helper/bot.json`, '{"id":"live-1","name":"Helper Bot"}')
    mkdirSync(`${dir}/bots/helper-old`)
    writeFileSync(`${dir}/bots/helper-old/bot.json`, '{"id":"gone-1","name":"Helper Bot"}')
    main.io.orcaBotIds = async () => new Set(['live-1'])
    mkdirSync(`${dir}/bots/broken`)
    writeFileSync(`${dir}/bots/broken/bot.json`, '{nope')
    mkdirSync(`${dir}/proj`)
    mkdirSync(`${dir}/proj-wt`)
    main.io.botsDir = () => `${dir}/bots`
    const workspaces = [
      { id: 'w1', kind: 'worktree', name: 'proj', path: `${dir}/proj`, branch: 'main', hostId: null, projectId: 'p1' },
      { id: 'w2', kind: 'worktree', name: 'proj-wt', path: `${dir}/proj-wt`, branch: 'x', hostId: null, projectId: 'p1' }
    ]
    const worker = await mountWorker(main, {
      hooks: ['agent.launch.before', 'workspace.create.after'],
      host: mockHost({
        capabilities: ['settings:own', 'workspace:read'],
        settings: {
          profiles: JSON.stringify({ Eng: { claude: { disablePlugins: ['superpowers'], disableSkills: ['dataviz'] } } }),
          workspaceProfiles: '{"w1":"Eng"}',
          botProfiles: JSON.stringify({ [`${dir}/bots/helper`]: 'Eng' }),
          managedFiles: '{}'
        },
        results: { 'workspace.list': { workspaces, truncated: false } }
      })
    })
    assert.deepEqual(await worker.request('bots'), [
      { folder: `${dir}/bots/broken`, name: 'broken', live: false },
      { folder: `${dir}/bots/helper`, name: 'Helper Bot', live: true },
      { folder: `${dir}/bots/helper-old`, name: 'Helper Bot', live: false }
    ])
    main.io.orcaBotIds = async () => null // CLI could not answer: nothing is called gone
    assert.ok((await worker.request('bots')).every((b) => b.live === null))
    const files = await worker.request('files')
    assert.deepEqual(files.map((f) => [f.folder, f.profile, f.error]), [
      [`${dir}/bots/helper`, 'Eng', undefined],
      [`${dir}/proj`, 'Eng', undefined]
    ])
    assert.deepEqual(readJson(settingsFile(`${dir}/bots/helper`)), {
      enabledPlugins: { 'superpowers@claude-plugins-official': false, 'superpowers@synced': false },
      skillOverrides: { dataviz: 'off' }
    })
    const ev = { agent: 'claude', workspaceId: 'w1', workspaceKind: 'worktree' as const, terminalId: 't', command: 'claude', env: {} }
    assert.deepEqual(await worker.hooks.fire('agent.launch.before', ev), { kind: 'continue', event: ev })
    assert.ok(worker.logs.some((l) => l.includes('comes from .claude/settings.local.json')))

    await worker.hooks.fire('workspace.create.after', { workspaceId: 'w2', kind: 'worktree', path: `${dir}/proj-wt`, branch: 'x' })
    assert.equal(readJson(settingsFile(`${dir}/proj-wt`)).skillOverrides.dataviz, 'off')
    assert.deepEqual(JSON.parse(String(worker.host.data().settings.workspaceProfiles)), { w1: 'Eng', w2: 'Eng' })

    // Unmapping the bot takes its file back.
    await worker.request('settings.write', { key: 'botProfiles', value: '{}' })
    await worker.request('files')
    assert.equal(existsSync(settingsFile(`${dir}/bots/helper`)), false)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a list key: adds only missing items after the owner\'s, and takes back exactly those', () => {
  const dir = tmp()
  try {
    mkdirSync(`${dir}/.claude`)
    const text = JSON.stringify({ deniedMcpServers: [{ serverName: 'mine' }, { serverUrl: 'https://example.com/*' }] }, null, 2) + '\n'
    writeFileSync(settingsFile(dir), text)
    const deny = (...names: string[]) => ({ profile: 'A', keys: { deniedMcpServers: names.map((serverName) => ({ serverName })) } })
    const r = applyFolder(dir, undefined, deny('mine', 'docs', 'claude.ai Example'))
    assert.deepEqual(readJson(settingsFile(dir)).deniedMcpServers, [{ serverName: 'mine' }, { serverUrl: 'https://example.com/*' }, { serverName: 'docs' }, { serverName: 'claude.ai Example' }])
    // The record goes through JSON settings; a second sync changes nothing.
    const stored = JSON.parse(JSON.stringify(r.record))
    assert.deepEqual(applyFolder(dir, stored, deny('mine', 'docs', 'claude.ai Example')).record, r.record)
    const r2 = applyFolder(dir, stored, deny('docs'))
    assert.deepEqual(readJson(settingsFile(dir)).deniedMcpServers.length, 3)
    // The owner adds an entry meanwhile: it stays.
    const now = readJson(settingsFile(dir))
    writeFileSync(settingsFile(dir), JSON.stringify({ deniedMcpServers: [...now.deniedMcpServers, { serverName: 'later' }] }))
    applyFolder(dir, r2.record, undefined)
    assert.deepEqual(readJson(settingsFile(dir)).deniedMcpServers, [{ serverName: 'mine' }, { serverUrl: 'https://example.com/*' }, { serverName: 'later' }])

    writeFileSync(settingsFile(dir), text)
    applyFolder(dir, applyFolder(dir, undefined, deny('docs')).record, undefined)
    assert.equal(readFileSync(settingsFile(dir), 'utf8'), text)
    writeFileSync(settingsFile(dir), '{"deniedMcpServers":{}}')
    assert.ok(applyFolder(dir, undefined, deny('docs')).error?.includes('not a list'))
    assert.equal(readFileSync(settingsFile(dir), 'utf8'), '{"deniedMcpServers":{}}')
    // A file the plugin created goes away again.
    rmSync(`${dir}/.claude`, { recursive: true })
    applyFolder(dir, applyFolder(dir, undefined, deny('docs')).record, undefined)
    assert.equal(existsSync(settingsFile(dir)), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a bot's own tools are never denied, in its file or in a terminal launch there", () => {
  const dir = tmp()
  try {
    mkdirSync(`${dir}/.orca`)
    writeFileSync(`${dir}/.orca/bot-tools.json`, JSON.stringify({ servers: [{ name: 'docs', url: 'https://example.com' }, null] }))
    const rules = { disableMcpServers: ['docs', 'search'] }
    assert.deepEqual(main.adapters.claude.files!(rules, dir).deniedMcpServers, [{ serverName: 'search' }])
    assert.deepEqual(main.adapters.claude.files!(rules, `${dir}/other`).deniedMcpServers, [{ serverName: 'docs' }, { serverName: 'search' }])
    assert.ok(!main.adapters.claude.launch(rules, { command: 'claude', env: {} }, dir)!.command.includes('docs'))
    // No MCP servers in the profile: the file gets no such key, as before.
    assert.deepEqual(Object.keys(main.adapters.claude.files!({ disableSkills: ['x'] }, dir)), ['enabledPlugins', 'skillOverrides'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MCP scan: project servers are never started, hidden duplicates and local servers are found', async () => {
  const dir = tmp()
  try {
    mkdirSync(`${dir}/repo`)
    writeFileSync(`${dir}/.mcp.json`, '{"mcpServers":{"above":{}}}')
    writeFileSync(`${dir}/repo/.mcp.json`, '{"mcpServers":{"proj":{"command":"x","env":{"KEY":"secret"}}}}')
    // A stand-in Claude: `copy` shows only once `claude.ai Docs` is denied.
    const calls: { sources: string; settings: any }[] = []
    const status = async (_c: string, _d: string, sources: string, settings: any) => {
      calls.push({ sources, settings })
      const denied = new Set(settings.deniedMcpServers.map((d: any) => d.serverName))
      const all = [{ name: 'claude.ai Docs', scope: 'claudeai' }, { name: 'mine', scope: 'user' }]
      if (denied.has('claude.ai Docs')) all.push({ name: 'plugin:tools:docs', scope: 'dynamic' })
      if (sources.includes('local')) all.push({ name: 'here', scope: 'local' })
      return all.filter((s) => !denied.has(s.name))
    }
    const found = await probeMcpServers('/cfg', `${dir}/repo`, status)
    assert.deepEqual(found, [
      { name: 'above', kind: 'project' },
      { name: 'claude.ai Docs', kind: 'claude.ai' },
      { name: 'here', kind: 'local' },
      { name: 'mine', kind: 'user' },
      { name: 'plugin:tools:docs', kind: 'plugin', duplicate: true },
      { name: 'proj', kind: 'project' }
    ])
    assert.ok(calls.every((c) => c.settings.disabledMcpjsonServers.includes('proj') && c.settings.disabledMcpjsonServers.includes('above')))
    // A .mcp.json that does not parse cannot be held back by name: the project layer is left out.
    calls.length = 0
    writeFileSync(`${dir}/repo/.mcp.json`, '{oops')
    await probeMcpServers('/cfg', `${dir}/repo`, status)
    assert.ok(calls.length > 0 && calls.every((c) => !c.sources.includes('project')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
