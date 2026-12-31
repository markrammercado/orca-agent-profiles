// Sidebar panel: create, edit and delete profiles, pick the Claude plugins, skills and MCP servers they turn off,
// assign profiles to workspaces and bots, and show the profile files the worker wrote.
// Storage stays the plugin's JSON settings, which the worker reads.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  on,
  plugin,
  read,
  Row,
  Select,
  set,
  settings,
  Spinner,
  Stack,
  Table,
  Text,
  type PanelContext
} from 'orca'
import type { BotRow, FileStatus, Inventory, McpInventory, WorkspaceRow } from './protocol'

type ClaudeRules = { disablePlugins?: string[]; disableSkills?: string[]; disableMcpServers?: string[] }
type Profiles = Record<string, Record<string, unknown> & { claude?: ClaudeRules }>
type Mapping = Record<string, string>

const profiles = atom<Profiles | null>(null)
const mapping = atom<Mapping | null>(null)
const botMapping = atom<Mapping>({})
const bots = atom<BotRow[]>([])
const files = atom<FileStatus[]>([])
const settingsError = atom<string | null>(null)
const inventory = atom<Inventory | null>(null)
const scanning = atom(false)
const mcp = atom<McpInventory | null>(null)
const scanningMcp = atom(false)
const scanError = atom<string | null>(null)
const workspaces = atom<WorkspaceRow[]>([])
const currentId = atom<string | null>(null)
const editing = atom('editing', '', { persist: 'plugin' })
const newName = atom('newName', '')
const skillFilter = atom('skillFilter', '')
const mcpFilter = atom('mcpFilter', '')
const assignWs = atom('assignWs', '')
const assignProfile = atom('assignProfile', '')
const confirmDelete = atom<string | null>(null)

const NONE = '__none__'
// Orca's Table treats a plain click in "multiple" mode as "select only this row" (Cmd/Ctrl-click adds),
// so several rows could not be picked with clicks. In "single" mode every click reports the clicked row:
// the panel toggles that row in the profile and keeps the table's own selection empty; ✓ shows what is off.
const TOGGLE_ROWS = { selectionMode: 'single', selected: [] as string[] } as const

function parseObject(raw: unknown, key: string): Record<string, any> {
  const v = typeof raw === 'string' && raw.trim() ? JSON.parse(raw) : {}
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${key} is not a JSON object`)
  return v
}

async function loadSettings(): Promise<void> {
  const all = await settings.get()
  try {
    set(profiles, parseObject(all.profiles, 'profiles'))
    set(mapping, parseObject(all.workspaceProfiles, 'workspaceProfiles'))
    set(botMapping, parseObject(all.botProfiles, 'botProfiles'))
    set(settingsError, null)
  } catch (err) {
    // Never overwrite settings the panel cannot read: the owner fixes them in Settings first.
    set(settingsError, String(err instanceof Error ? err.message : err))
  }
}

async function loadWorkspaces(): Promise<void> {
  const answer = await plugin.request('workspaces')
  set(workspaces, answer.workspaces)
  set(currentId, answer.currentId)
}

async function scan(rescan: boolean): Promise<void> {
  set(scanning, true)
  set(scanError, null)
  try {
    set(inventory, await plugin.request('inventory', { rescan, workspaceId: read(currentId) ?? undefined }, { timeoutMs: 60000 }))
  } catch (err) {
    set(scanError, String(err instanceof Error ? err.message : err))
  } finally {
    set(scanning, false)
  }
}

async function scanMcp(rescan: boolean): Promise<void> {
  set(scanningMcp, true)
  try {
    set(mcp, await plugin.request('mcpServers', { rescan, workspaceId: read(currentId) ?? undefined }, { timeoutMs: 120000 }))
  } catch (err) {
    set(mcp, { servers: read(mcp)?.servers ?? [], error: String(err instanceof Error ? err.message : err) })
  } finally {
    set(scanningMcp, false)
  }
}

const saveProfiles = (next: Profiles) => (set(profiles, next), settings.set('profiles', JSON.stringify(next, null, 2)))
const saveMapping = (next: Mapping) => (set(mapping, next), settings.set('workspaceProfiles', JSON.stringify(next, null, 2)))
const saveBotMapping = (next: Mapping) => (set(botMapping, next), settings.set('botProfiles', JSON.stringify(next, null, 2)))

function updateClaude(name: string, change: (rules: ClaudeRules) => ClaudeRules): Promise<void> {
  const all = read(profiles) ?? {}
  const profile = all[name] ?? {}
  return saveProfiles({ ...all, [name]: { ...profile, claude: change({ disablePlugins: [], disableSkills: [], ...profile.claude }) } })
}

async function createProfile(): Promise<void> {
  const name = read(newName).trim()
  if (!name || (read(profiles) ?? {})[name]) return
  await saveProfiles({ ...(read(profiles) ?? {}), [name]: { claude: { disablePlugins: [], disableSkills: [] } } })
  set(editing, name)
  set(newName, '')
}

async function deleteProfile(name: string): Promise<void> {
  const { [name]: _, ...rest } = read(profiles) ?? {}
  await saveProfiles(rest)
  // Mappings to a deleted profile would only log "unknown profile" at every launch.
  await saveMapping(Object.fromEntries(Object.entries(read(mapping) ?? {}).filter(([, p]) => p !== name)))
  await saveBotMapping(Object.fromEntries(Object.entries(read(botMapping)).filter(([, p]) => p !== name)))
  set(editing, Object.keys(rest)[0] ?? '')
}

/** Which mapping key a workspace uses: its id, or its path for older entries. */
function mappedKey(m: Mapping, ws: WorkspaceRow): string | undefined {
  return ws.id in m ? ws.id : ws.path in m ? ws.path : undefined
}

async function assignBot(folder: string, profile: string): Promise<void> {
  const { [folder]: _, ...rest } = read(botMapping)
  await saveBotMapping(profile === NONE ? rest : { ...rest, [folder]: profile })
}

async function assign(ws: WorkspaceRow, profile: string): Promise<void> {
  const m = { ...(read(mapping) ?? {}) }
  delete m[ws.id]
  delete m[ws.path]
  if (profile !== NONE) m[ws.id] = profile
  await saveMapping(m)
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    settings.onDidChange(() => void loadSettings()),
    on('workspace.changed', ({ context }) => {
      set(currentId, context?.workspaceId ?? null)
      void loadWorkspaces()
    }),
    plugin.on('files.changed', (status) => set(files, status))
  )
  void loadSettings()
  void plugin.request('bots').then((b) => set(bots, b))
  void plugin.request('files').then((f) => set(files, f))
  void loadWorkspaces().then(() => Promise.all([scan(false), scanMcp(false)]))
}

function currentWorkspace(names: string[]) {
  const id = read(currentId)
  const ws = read(workspaces).find((w) => w.id === id)
  if (!ws) return <Text muted>No workspace is focused.</Text>
  const m = read(mapping) ?? {}
  const key = mappedKey(m, ws)
  const profile = key ? m[key] : undefined
  const problem = profile && read(files).find((f) => f.folder === ws.path)?.error
  return (
    <Card title="This workspace" description={ws.path}>
      <Row gap="sm" align="center">
        <Text weight="semibold">{ws.name}</Text>
        <Badge tone={profile ? 'accent' : 'neutral'}>{profile ?? 'No profile'}</Badge>
      </Row>
      <Select
        label="Profile for this workspace"
        value={profile ?? NONE}
        options={[{ value: NONE, label: 'No profile' }, ...names.map((n) => ({ value: n, label: n }))]}
        onChange={(v) => assign(ws, v)}
      />
      {problem ? <Callout tone="warning">{problem}</Callout> : null}
    </Card>
  )
}

function profileEditor(name: string) {
  const rules: ClaudeRules = (read(profiles) ?? {})[name]?.claude ?? {}
  const offPlugins = rules.disablePlugins ?? []
  const offSkills = rules.disableSkills ?? []
  const inv = read(inventory)
  // An entry is a bare name (all sources) or one `name@source`; both select the plugin's row.
  const offNames = new Set(offPlugins.map((p) => p.split('@')[0]))
  const installed = inv?.plugins ?? []
  const pluginRows = [
    ...installed,
    ...[...offNames].filter((n) => !installed.some((p) => p.name === n)).map((n) => ({ name: n, sources: ['not installed'] }))
  ].map((p) => ({
    key: p.name,
    cells: { off: offNames.has(p.name), plugin: p.name, sources: p.sources.map((s) => s.split('@')[1] ?? s).join(', ') }
  }))

  // A plugin's servers (plugin:<plugin>:<server>) go with it when every source of it is off.
  const viaPlugin = (server: string) => {
    const p = server.startsWith('plugin:') ? server.split(':')[1] : ''
    if (!p) return undefined
    const sources = installed.find((x) => x.name === p)?.sources ?? []
    return offPlugins.includes(p) || (sources.length > 0 && sources.every((s) => offPlugins.includes(s))) ? p : undefined
  }
  const offMcp = rules.disableMcpServers ?? []
  const servers = read(mcp)?.servers ?? []
  const mcpRows = [
    ...servers,
    ...offMcp.filter((n) => !servers.some((s) => s.name === n)).map((n) => ({ name: n, kind: 'not found here', duplicate: false }))
  ].map((s) => {
    const p = viaPlugin(s.name)
    const kind = `${s.kind}${s.duplicate ? ' (duplicate)' : ''}${p ? `, off with plugin ${p}` : ''}`
    return { key: s.name, cells: { off: !!p || offMcp.includes(s.name), server: s.name, kind } }
  })
  const mcpQuery = read(mcpFilter).trim().toLowerCase()

  const filter = read(skillFilter).trim().toLowerCase()
  const allSkills = [...new Set([...(inv?.skills ?? []), ...offSkills])].sort()
  const visible = allSkills.filter((s) => !filter || s.toLowerCase().includes(filter))

  return (
    <Stack gap="sm">
      <Collapsible title={`Claude plugins turned off (${offNames.size})`} defaultOpen>
        <Text muted size="xs">Click a row to turn it off or on again (✓ = off). A plugin is turned off in every source it is installed from (marketplaces, @synced, @skills-dir).</Text>
        <Table
          label="Claude plugins"
          columns={[
            { key: 'off', label: 'Off', width: 'xs' },
            { key: 'plugin', label: 'Plugin' },
            { key: 'sources', label: 'Sources', hideBelow: 'sm' }
          ]}
          rows={pluginRows}
          {...TOGGLE_ROWS}
          loading={read(scanning) && !inv}
          emptyText="No plugins found."
          maxHeight="md"
          onSelectionChange={({ keys }) =>
            // Off again drops every entry of that plugin (a typed `name@source` too); on adds it by bare name.
            keys[0] &&
            updateClaude(name, (r) => {
              const old = r.disablePlugins ?? []
              const k = keys[0]
              return { ...r, disablePlugins: old.some((p) => p.split('@')[0] === k) ? old.filter((p) => p.split('@')[0] !== k) : [...old, k] }
            })
          }
        />
      </Collapsible>
      <Collapsible title={`Skills turned off (${offSkills.length})`}>
        <Input label="Filter skills" type="search" value={read(skillFilter)} onChange={(v) => set(skillFilter, v)} />
        <Table
          label="Skills"
          columns={[
            { key: 'off', label: 'Off', width: 'xs' },
            { key: 'skill', label: 'Skill' }
          ]}
          rows={visible.map((s) => ({ key: s, cells: { off: offSkills.includes(s), skill: s } }))}
          {...TOGGLE_ROWS}
          loading={read(scanning) && !inv}
          emptyText={inv?.skills.length === 0 ? 'Skills could not be read; press Rescan.' : 'No skill matches.'}
          maxHeight="md"
          onSelectionChange={({ keys }) =>
            keys[0] &&
            updateClaude(name, (r) => {
              const old = r.disableSkills ?? []
              return { ...r, disableSkills: old.includes(keys[0]) ? old.filter((s) => s !== keys[0]) : [...old, keys[0]] }
            })
          }
        />
      </Collapsible>
      <Collapsible title={`MCP servers turned off (${mcpRows.filter((r) => r.cells.off).length})`}>
        <Text muted size="xs">A duplicate is a second copy of a server: Claude loads it only when the other copy is off, so turn off both. Servers of a plugin that is off are off with it.</Text>
        <Input label="Filter MCP servers" type="search" value={read(mcpFilter)} onChange={(v) => set(mcpFilter, v)} />
        <Table
          label="MCP servers"
          columns={[
            { key: 'off', label: 'Off', width: 'xs' },
            { key: 'server', label: 'Server' },
            { key: 'kind', label: 'Kind' }
          ]}
          rows={mcpRows.filter((r) => !mcpQuery || `${r.key} ${r.cells.kind}`.toLowerCase().includes(mcpQuery))}
          {...TOGGLE_ROWS}
          loading={read(scanningMcp) && !read(mcp)}
          emptyText={servers.length === 0 ? 'No MCP servers found.' : 'No MCP server matches.'}
          maxHeight="md"
          onSelectionChange={({ keys }) =>
            // Off only through its plugin: nothing to toggle here, the plugin's row does it.
            keys[0] &&
            (offMcp.includes(keys[0]) || !viaPlugin(keys[0])) &&
            updateClaude(name, (r) => {
              const old = r.disableMcpServers ?? []
              return { ...r, disableMcpServers: old.includes(keys[0]) ? old.filter((s) => s !== keys[0]) : [...old, keys[0]] }
            })
          }
        />
      </Collapsible>
    </Stack>
  )
}

function profilesCard(names: string[]) {
  const current = names.includes(read(editing)) ? read(editing) : names[0] ?? ''
  return (
    <Card title="Profiles">
      {names.length ? (
        <Row gap="xs" align="end">
          <Select label="Edit profile" value={current} options={names.map((n) => ({ value: n, label: n }))} onChange={(v) => set(editing, v)} />
          <IconButton icon="delete" label={`Delete profile ${current}`} tone="danger" variant="ghost" onPress={() => set(confirmDelete, current)} />
        </Row>
      ) : (
        <EmptyState title="No profiles yet" description="Create one below." icon="bot" />
      )}
      {read(confirmDelete) === current && current ? (
        <Callout tone="danger" title={`Delete "${current}"?`}>
          <Text>Workspaces using it go back to no profile.</Text>
          <Row gap="xs">
            <Button tone="danger" size="sm" onPress={() => (set(confirmDelete, null), deleteProfile(current))}>
              Delete
            </Button>
            <Button variant="ghost" size="sm" onPress={() => set(confirmDelete, null)}>
              Cancel
            </Button>
          </Row>
        </Callout>
      ) : null}
      <Row gap="xs" align="end">
        <Input label="New profile name" value={read(newName)} onChange={(v) => set(newName, v)} onSubmit={() => createProfile()} />
        <Button icon="add" disabled={!read(newName).trim() || names.includes(read(newName).trim())} onPress={createProfile}>
          Create
        </Button>
      </Row>
      {current ? profileEditor(current) : null}
      <Row gap="sm" align="center">
        <Button size="sm" variant="outline" icon="refresh" disabled={read(scanning) || read(scanningMcp)} onPress={() => Promise.all([scan(true), scanMcp(true)])}>
          Rescan installed
        </Button>
        {read(scanning) || read(scanningMcp) ? <Spinner label="Reading Claude's plugins, skills and MCP servers" labelHidden /> : null}
      </Row>
      {read(inventory)?.error ? <Callout tone="warning">{read(inventory)!.error}</Callout> : null}
      {read(mcp)?.error ? <Callout tone="warning">{read(mcp)!.error}</Callout> : null}
      {read(scanError) ? <Callout tone="danger">{read(scanError)}</Callout> : null}
    </Card>
  )
}

function assignments(names: string[]) {
  const m = read(mapping) ?? {}
  const all = read(workspaces)
  const label = (key: string) => all.find((w) => w.id === key || w.path === key)?.name ?? key
  const ws = all.find((w) => w.id === read(assignWs))
  const target = names.includes(read(assignProfile)) ? read(assignProfile) : names[0] ?? ''
  return (
    <Card title="Workspaces with a profile">
      {Object.keys(m).length === 0 ? <Text muted>None yet.</Text> : null}
      {Object.entries(m).map(([key, p]) => (
        <Row gap="xs" align="center" justify="between">
          <Stack gap="none">
            <Text truncate>{label(key)}</Text>
            <Text muted size="xs" truncate>{pathTail(all.find((w) => w.id === key || w.path === key)?.path ?? key)}</Text>
          </Stack>
          <Row gap="xs" align="center">
            <Badge tone={names.includes(p) ? 'accent' : 'warning'}>{names.includes(p) ? p : `${p} (missing)`}</Badge>
            <IconButton icon="close" label={`Remove profile from ${label(key)}`} variant="ghost" size="sm" onPress={() => {
              const { [key]: _, ...rest } = read(mapping) ?? {}
              return saveMapping(rest)
            }} />
          </Row>
        </Row>
      ))}
      <Select
        label="Workspace"
        placeholder="Pick a workspace"
        value={read(assignWs)}
        options={all.slice(0, 500).map((w) => ({ value: w.id, label: w.name }))}
        onChange={(v) => set(assignWs, v)}
      />
      <Row gap="xs" align="end">
        <Select label="Profile" value={target} options={names.map((n) => ({ value: n, label: n }))} onChange={(v) => set(assignProfile, v)} />
        <Button disabled={!ws || !target} onPress={() => ws && assign(ws, target)}>
          Assign
        </Button>
      </Row>
    </Card>
  )
}

/** The last two parts of a path: where a bot folder and its copy (`-2`) differ. */
const pathTail = (p: string) => p.split('/').filter(Boolean).slice(-2).join('/')

/** A bot home can also be a folder workspace with its own mapping, which applies when the bot has none. */
function viaWorkspace(folder: string): string | undefined {
  const ws = read(workspaces).find((w) => w.path === folder)
  const m = read(mapping) ?? {}
  return ws ? m[ws.id] ?? m[ws.path] : undefined
}

function botsCard(names: string[]) {
  const m = read(botMapping)
  const listed = read(bots)
  // Mapped folders that are no longer under ~/.orca/bots count as gone too.
  const all: BotRow[] = [...listed, ...Object.keys(m).filter((f) => !listed.some((b) => b.folder === f)).map((f) => ({ folder: f, name: f.split('/').pop() ?? f, live: false }))]
  const unknown = listed.some((b) => b.live === null)
  const shown = all.filter((b) => b.live !== false)
  // A deleted bot's folder stays on disk; only its mapping matters, so unmapped ones are hidden.
  const gone = all.filter((b) => b.live === false && m[b.folder])
  const dupNames = new Set(shown.map((b) => b.name).filter((n, i, a) => a.indexOf(n) !== i))
  const options = (folder: string) => [
    { value: NONE, label: 'No profile' },
    ...names.map((n) => ({ value: n, label: n })),
    ...(m[folder] && !names.includes(m[folder]) ? [{ value: m[folder], label: `${m[folder]} (missing)` }] : [])
  ]
  return (
    <Card title="Bots" description="A bot's profile is written into its home folder, so every chat with it uses it. A bot's own tools (orca bot tools) stay on, even when the profile turns off a server with the same name.">
      {unknown ? (
        <Callout tone="warning">Orca could not be asked which bots exist (`orca bot list`), so every bot folder is shown. Check the folder name.</Callout>
      ) : null}
      {shown.length === 0 ? <Text muted>No bots found in ~/.orca/bots.</Text> : null}
      {shown.map((b) => (
        <Row gap="sm" align="center" justify="between">
          <Stack gap="none">
            <Row gap="xs" align="center">
              <Text weight="semibold" truncate>{b.name}</Text>
              {dupNames.has(b.name) ? <Badge tone="warning">same name</Badge> : null}
            </Row>
            <Text muted size="xs" truncate>
              {pathTail(b.folder)}
              {viaWorkspace(b.folder) ? ` · workspace profile: ${viaWorkspace(b.folder)}` : ''}
            </Text>
          </Stack>
          <Select label={`Profile for ${b.name} (${pathTail(b.folder)})`} labelHidden value={m[b.folder] ?? NONE} options={options(b.folder)} onChange={(v) => assignBot(b.folder, v)} />
        </Row>
      ))}
      {gone.length ? (
        <Callout tone="warning" title="Bots no longer in Orca">
          <Text size="xs">Their folders are still on disk with the profile file. Remove the profile to take the file back.</Text>
          {gone.map((b) => (
            <Row gap="xs" align="center" justify="between">
              <Stack gap="none">
                <Text weight="semibold" truncate>{b.name} (deleted)</Text>
                <Text muted size="xs" truncate>{pathTail(b.folder)}</Text>
              </Stack>
              <Row gap="xs" align="center">
                <Badge tone="neutral">{m[b.folder]}</Badge>
                <IconButton icon="close" label={`Remove profile from ${pathTail(b.folder)}`} variant="ghost" size="sm" onPress={() => assignBot(b.folder, NONE)} />
              </Row>
            </Row>
          ))}
        </Callout>
      ) : null}
    </Card>
  )
}

/** What a profile-file folder is: the bot or workspace it belongs to. */
function folderLabel(folder: string): string {
  const bot = read(bots).find((b) => b.folder === folder)
  if (bot) return `${bot.name}${bot.live === false ? ' (deleted)' : ''}`
  return read(workspaces).find((w) => w.path === folder)?.name ?? folder.split('/').pop() ?? folder
}

function filesCard() {
  const status = read(files)
  return (
    <Card title="Profile files" description="Folders whose .claude settings file holds a profile. Only the plugin's own entries are changed.">
      {status.length === 0 ? <Text muted>None written.</Text> : null}
      {status.map((f) =>
        f.error ? (
          <Callout tone="danger" title={`${folderLabel(f.folder)} · ${pathTail(f.folder)}`}>
            {f.error}
          </Callout>
        ) : (
          <Row gap="xs" align="center" justify="between">
            <Stack gap="none">
              <Text weight="semibold" size="sm" truncate>{folderLabel(f.folder)}</Text>
              <Text muted size="xs" truncate>{pathTail(f.folder)}</Text>
            </Stack>
            <Badge tone="success">{f.profile ?? ''}</Badge>
          </Row>
        )
      )}
    </Card>
  )
}

export default function Panel() {
  const err = read(settingsError)
  if (err)
    return (
      <Callout tone="danger" title="Settings are not valid JSON">
        {err}. Fix them in Settings → Plugins → Agent Profiles; this panel will not overwrite them.
      </Callout>
    )
  if (!read(profiles)) return <Spinner label="Loading profiles" />
  const names = Object.keys(read(profiles)!).sort()
  return (
    <Stack gap="md">
      <Heading>Agent profiles</Heading>
      {currentWorkspace(names)}
      {assignments(names)}
      {botsCard(names)}
      {filesCard()}
      {profilesCard(names)}
      <Text muted size="xs">
        Profiles reach every Claude launch in a mapped bot home or local workspace (bots, native chats, terminals) through its .claude settings file, from the next start or resume. Terminal launches the file does not cover get the profile as a --settings flag.
      </Text>
    </Stack>
  )
}
