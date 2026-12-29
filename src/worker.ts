// Applies agent profiles two ways: writes them into .claude/settings.local.json of mapped bot homes and
// workspaces (reaches native chats and bots, src/files.ts), and changes terminal launches in folders the file
// does not cover (agent.launch.before). Answers the panel (src/panel.tsx) with plugins, skills, MCP servers,
// workspaces and bots.
import type { OrcaWorkerApi } from 'orca/worker'
import { readdirSync, readFileSync } from 'node:fs'
import type { BotRow, FileStatus } from './protocol'
import { botToolNames, claudeConfigDir, mergeInventory, orcaBotIds, probeClaude, probeMcpServers, scanPluginSources, type Inventory, type McpInventory } from './inventory'
import { applyFolder, isDir, type Desired, type FileRecord } from './files'

type Rules = Record<string, unknown>
type Launch = { command: string; env: Record<string, string> }
// A profile is { "<agent>": <rules for that agent> }; an adapter turns its rules into launch changes and,
// for agents that read a folder settings file, into that file's entries.
type Adapter = { launch: (rules: Rules, launch: Launch, folder?: string) => Launch | null; files?: (rules: Rules, folder?: string) => Desired['keys'] }

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

// Swappable in tests: where plugin sources come from.
export const io = {
  pluginSources: () => scanPluginSources([claudeConfigDir(), `${process.env.HOME}/.claude`]),
  probeClaude,
  probeMcpServers,
  claudeConfigDir,
  botsDir: () => `${process.env.HOME}/.orca/bots`,
  orcaBotIds
}

/** A bare plugin name means every source of it (Claude loads the next copy when one is off); `name@source` is kept as is. */
export function expandPlugins(entries: string[], sources: Map<string, Set<string>>): string[] {
  return [...new Set(entries.flatMap((e) => (e.includes('@') ? [e] : [...(sources.get(e) ?? [])])))]
}

// One `--settings` value: a POSIX single-quoted word (with '\'' escapes) or an unquoted word.
const SETTINGS_FLAG = /(^|\s)--settings(?:=|\s+)('[^']*'(?:\\''[^']*')*|[^\s'"]+)/g
const unquote = (w: string) => (w.startsWith("'") ? w.slice(1, -1).replace(/'\\''/g, "'") : w)

/** `folder`: a bot home's own tools (`orca bot tools`) are left out. Orca passes them with --mcp-config, and
 *  Claude's deny list matches those by name too, so a same-named entry would take the bot's tool away. */
function claudeKeys(rules: Rules, folder?: string) {
  const botTools = folder ? botToolNames(folder) : []
  const denied = [...new Set(strings(rules.disableMcpServers))].filter((s) => s.trim() && !botTools.includes(s))
  return {
    enabledPlugins: Object.fromEntries(expandPlugins(strings(rules.disablePlugins), io.pluginSources()).map((p) => [p, false])),
    skillOverrides: Object.fromEntries(strings(rules.disableSkills).map((s) => [s, 'off'])),
    // Only when used: profiles without MCP servers write exactly what they did before.
    ...(denied.length ? { deniedMcpServers: denied.map((serverName) => ({ serverName })) } : {})
  }
}

export const adapters: Record<string, Adapter> = {
  claude: {
  // Same keys in both routes: the folder file (project-local layer) and a --settings flag (this session only;
  // CLAUDE_CONFIG_DIR stays Orca's, which carries the account and status hooks).
  files: claudeKeys,
  launch(rules, launch, folder) {
    const ours = claudeKeys(rules, folder)
    const found = [...launch.command.matchAll(SETTINGS_FLAG)]
    // The last --settings flag wins and they do not merge, so an existing inline one is merged into ours.
    if (found.length === 1) {
      let theirs: Record<string, any>
      try {
        theirs = JSON.parse(unquote(found[0][2]))
      } catch {
        return null // a settings file path or odd quoting: leave the launch alone
      }
      if (!theirs || typeof theirs !== 'object' || Array.isArray(theirs)) return null
      const merged = {
        ...theirs,
        enabledPlugins: { ...theirs.enabledPlugins, ...ours.enabledPlugins },
        skillOverrides: { ...theirs.skillOverrides, ...ours.skillOverrides },
        ...(ours.deniedMcpServers ? { deniedMcpServers: [...(Array.isArray(theirs.deniedMcpServers) ? theirs.deniedMcpServers : []), ...ours.deniedMcpServers] } : {})
      }
      const m = found[0]
      const command = launch.command.slice(0, m.index) + `${m[1]}--settings ${shellQuote(JSON.stringify(merged))}` + launch.command.slice(m.index! + m[0].length)
      return { ...launch, command }
    }
    if (found.length > 1 || /(^|\s)--settings([\s=]|$)/.test(launch.command)) return null
    // Insert right after the executable so the flag never lands after a `--` or a trailing prompt.
    const m = /^(\S+)(.*)$/s.exec(launch.command)
    if (!m || /^['"]/.test(m[1])) return null
    return { ...launch, command: `${m[1]} --settings ${shellQuote(JSON.stringify(ours))}${m[2]}` }
  }
  }
}

const parseJson = (raw: unknown): Record<string, unknown> => {
  const v = typeof raw === 'string' && raw.trim() ? JSON.parse(raw) : {}
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
}

const isWslPath = (p: string) => /^(\\\\wsl\.localhost\\|\\\\wsl\$\\|\/\/wsl\.localhost\/)/i.test(p)
const isLocal = (w: { hostId: string | null; path: string }) => (w.hostId === null || w.hostId === 'local') && !isWslPath(w.path)

const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
type Ws = { id: string; path: string; hostId: string | null; projectId?: string | null }
type Config = { profiles: Record<string, unknown>; workspaceProfiles: Record<string, unknown>; botProfiles: Record<string, unknown>; managedFiles: Record<string, FileRecord> }

/** Settings the owner edits (panel or Settings); `managedFiles` is written by the worker only. */
const EDITABLE = ['profiles', 'workspaceProfiles', 'botProfiles']

/** Bot homes under ~/.orca/bots; the name comes from bot.json (Orca's internal format) only when it reads cleanly. */
export async function listBots(): Promise<BotRow[]> {
  const dir = io.botsDir()
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  const live = await io.orcaBotIds()
  return entries
    .filter((d) => !d.startsWith('.') && isDir(`${dir}/${d}`))
    .map((d) => {
      let name = d
      let id: string | null = null
      try {
        const json = JSON.parse(readFileSync(`${dir}/${d}/bot.json`, 'utf8'))
        if (typeof json?.name === 'string' && json.name.trim()) name = json.name.trim()
        if (typeof json?.id === 'string') id = json.id
      } catch {}
      // A folder whose bot.json has no id (a group room) is never a bot Orca lists.
      return { folder: `${dir}/${d}`, name, live: live ? !!id && live.has(id) : null }
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.folder.localeCompare(b.folder))
}

/** Folder -> the file entries its profile wants: mapped local workspaces, then bot homes (a bot mapping wins). */
export function desiredFolders(cfg: Config, workspaces: Ws[]): Map<string, Desired> {
  const out = new Map<string, Desired>()
  const add = (folder: string, name: unknown) => {
    const profile = typeof name === 'string' ? cfg.profiles[name] : undefined
    if (!isObject(profile)) return // unknown profile: the panel shows it as missing; nothing is written
    const keys: Desired['keys'] = {}
    for (const [agent, adapter] of Object.entries(adapters))
      if (adapter.files && isObject(profile[agent])) Object.assign(keys, adapter.files(profile[agent], folder))
    out.set(folder, { profile: name as string, keys })
  }
  for (const ws of workspaces) if (isLocal(ws)) add(ws.path, cfg.workspaceProfiles[ws.id] ?? cfg.workspaceProfiles[ws.path])
  for (const [folder, name] of Object.entries(cfg.botProfiles)) if (folder.startsWith('/')) add(folder.replace(/\/+$/, ''), name)
  return out
}

export default function activate(orca: OrcaWorkerApi): void {
  // Read/write the two settings from `orca plugin dev request` (no CLI edits plugin settings).
  orca.panels.handle('settings.read', async () => orca.settings.get())
  orca.panels.handle('settings.write', async (input) => {
    const { key, value } = input as { key: string; value: string }
    if (!EDITABLE.includes(key)) throw new Error(`unknown setting ${key}`)
    parseJson(value) // refuse invalid JSON before it is stored
    await orca.settings.set(key, value)
    return { ok: true }
  })

  const readConfig = async (): Promise<Config> => {
    const all = await orca.settings.get()
    return {
      profiles: parseJson(all.profiles),
      workspaceProfiles: parseJson(all.workspaceProfiles),
      botProfiles: parseJson(all.botProfiles),
      managedFiles: parseJson(all.managedFiles) as Config['managedFiles']
    }
  }

  // Profile files: one sync at a time, after start, settings changes and new worktrees.
  let fileErrors = new Map<string, string>()
  const status = (managed: Config['managedFiles']): FileStatus[] =>
    [...new Set([...Object.keys(managed), ...fileErrors.keys()])].sort().map((folder) => ({
      folder,
      profile: managed[folder]?.profile ?? null,
      ...(fileErrors.has(folder) ? { error: fileErrors.get(folder) } : {})
    }))
  async function syncFiles(why: string): Promise<void> {
    if (process.platform === 'win32') return // paths and quoting here are POSIX
    let cfg: Config
    try {
      cfg = await readConfig()
    } catch (err) {
      orca.log(`settings are not valid JSON, profile files unchanged: ${String(err)}`)
      return
    }
    const { workspaces, truncated } = await orca.host.call('workspace.list')
    const desired = desiredFolders(cfg, workspaces)
    const next: Config['managedFiles'] = {}
    const errors = new Map<string, string>()
    for (const folder of new Set([...Object.keys(cfg.managedFiles), ...desired.keys()])) {
      // A cut-off workspace list cannot tell a removed mapping from an unlisted one: take nothing back then.
      if (truncated && !desired.has(folder)) {
        next[folder] = cfg.managedFiles[folder]
        continue
      }
      const r = applyFolder(folder, cfg.managedFiles[folder], desired.get(folder))
      if (r.record) next[folder] = r.record
      if (r.error) errors.set(folder, r.error)
    }
    fileErrors = errors
    for (const e of errors.values()) orca.log(`profile files: ${e}`)
    if (JSON.stringify(next) !== JSON.stringify(cfg.managedFiles)) await orca.settings.set('managedFiles', JSON.stringify(next, null, 2))
    orca.log(`profile files synced (${why}): ${Object.keys(next).length} folder(s), ${errors.size} error(s)`)
    orca.panels.post('files.changed', status(next))
  }
  let syncing: Promise<void> = Promise.resolve()
  const sync = (why: string) => (syncing = syncing.then(() => syncFiles(why)).catch((err) => orca.log(`profile files: sync failed: ${String(err)}`)))
  orca.settings.onDidChange(({ key }) => void (EDITABLE.includes(key) && sync(`${key} changed`)))
  void sync('worker start')

  orca.panels.handle('bots', () => listBots())
  orca.panels.handle('files', async () => {
    await sync('panel') // so a file the owner fixed by hand stops showing its old error
    return status(parseJson(await orca.settings.get('managedFiles')) as Config['managedFiles'])
  })

  // A new worktree of a project gets the profile its other mapped workspaces share (mapped by id, so it shows in the panel).
  orca.hooks.on('workspace.create.after', async (event) => {
    if (event.kind !== 'worktree') return
    const { workspaces } = await orca.host.call('workspace.list')
    const ws = workspaces.find((w) => w.id === event.workspaceId) ?? workspaces.find((w) => w.path === event.path)
    if (!ws || !ws.projectId || !isLocal(ws)) return void orca.log(`new worktree ${event.path}: not listed yet or not local, no profile`)
    let mapping: Record<string, unknown>
    try {
      mapping = parseJson(await orca.settings.get('workspaceProfiles'))
    } catch {
      return void orca.log('workspaceProfiles is not valid JSON, new worktree left alone')
    }
    if (typeof (mapping[ws.id] ?? mapping[ws.path]) !== 'string') {
      const names = new Set(
        workspaces.filter((w) => w.projectId === ws.projectId && w.id !== ws.id).map((w) => mapping[w.id] ?? mapping[w.path]).filter((n) => typeof n === 'string')
      )
      if (names.size !== 1) return void (names.size > 1 && orca.log(`new worktree ${ws.path}: its project's workspaces use different profiles, none picked`))
      const [name] = names as Set<string>
      await orca.settings.set('workspaceProfiles', JSON.stringify({ ...mapping, [ws.id]: name }, null, 2))
      orca.log(`new worktree ${ws.path} gets profile "${name}" from its project`)
    }
    await sync('new worktree')
  })

  orca.panels.handle('workspaces', async () => {
    const [{ workspaces }, ctx] = await Promise.all([orca.host.call('workspace.list'), orca.host.call('workspace.readContext')])
    return { workspaces: workspaces.map((w) => ({ id: w.id, name: w.name, path: w.path })), currentId: ctx?.workspaceId ?? null }
  })

  /** Where Claude is asked: the workspace's folder, so project-level plugins and servers show up; else a neutral one. */
  async function probeFolder(workspaceId?: string): Promise<string> {
    const { workspaces } = await orca.host.call('workspace.list')
    const ws = workspaces.find((w) => w.id === workspaceId)
    return ws && isLocal(ws) ? ws.path : process.env.TMPDIR || '/tmp'
  }

  // Apart from `inventory`, because it takes several Claude starts: plugins and skills need not wait for it.
  let cachedMcp: Promise<McpInventory> | null = null
  orca.panels.handle('mcpServers', async (input) => {
    const { rescan, workspaceId } = input ?? {}
    if (cachedMcp && !rescan) return cachedMcp
    cachedMcp = (async () => {
      try {
        return { servers: await io.probeMcpServers(io.claudeConfigDir(), await probeFolder(workspaceId)) }
      } catch (err) {
        orca.log(`claude MCP probe failed: ${String(err)}`)
        return { servers: [], error: `MCP servers could not be read from Claude: ${String(err)}` }
      }
    })()
    return cachedMcp
  })

  // shortcut: the cache lives in worker memory, so an idle worker restart rescans; keep it in storage if that gets slow.
  let cached: Promise<Inventory> | null = null
  orca.panels.handle('inventory', async (input) => {
    const { rescan, workspaceId } = input ?? {}
    if (cached && !rescan) return cached
    cached = (async () => {
      const configDir = io.claudeConfigDir()
      const cwd = await probeFolder(workspaceId)
      try {
        return mergeInventory(configDir, io.pluginSources(), await io.probeClaude(configDir, cwd))
      } catch (err) {
        orca.log(`claude probe failed, showing plugins from disk only: ${String(err)}`)
        return mergeInventory(configDir, io.pluginSources(), null, `Skills could not be read from Claude: ${String(err)}`)
      }
    })()
    cached.catch(() => (cached = null))
    return cached
  })

  orca.hooks.on('agent.launch.before', async (event, next) => {
    // Every call is logged so `orca plugin logs` shows which launchers reach this hook.
    orca.log(`launch hook: agent=${event.agent} workspace=${event.workspaceId} kind=${event.workspaceKind} terminal=${event.terminalId ?? '-'} command=${event.command.slice(0, 160)}`)
    const adapter = adapters[event.agent]
    // Quoting above is POSIX; Windows shells need their own adapter variant.
    if (!adapter || !event.workspaceId || process.platform === 'win32') return undefined

    const { workspaces } = await orca.host.call('workspace.list')
    const ws = workspaces.find((w) => w.id === event.workspaceId)
    // Leave WSL, SSH and runtime: launches unchanged, and unknown workspaces too.
    if (!ws || !isLocal(ws)) return undefined

    let profiles: Record<string, unknown>, mapping: Record<string, unknown>
    try {
      profiles = parseJson(await orca.settings.get('profiles'))
      mapping = parseJson(await orca.settings.get('workspaceProfiles'))
    } catch (err) {
      orca.log(`settings are not valid JSON, launch unchanged: ${String(err)}`)
      return undefined
    }
    const name = mapping[ws.id] ?? mapping[ws.path]
    if (typeof name !== 'string') return undefined
    const profile = profiles[name] as Record<string, unknown> | undefined
    if (!profile) {
      orca.log(`workspace ${ws.path} maps to unknown profile "${name}", launch unchanged`)
      return undefined
    }
    const rules = profile[event.agent]
    if (!rules || typeof rules !== 'object') return undefined
    // The folder file already carries this profile for every Claude launch there: do not apply it twice.
    if (adapter.files) {
      await syncing
      const rec = (parseJson(await orca.settings.get('managedFiles')) as Config['managedFiles'])[ws.path]
      if (rec?.profile === name && !fileErrors.has(ws.path)) {
        orca.log(`profile "${name}" for ${event.agent} in ${ws.path} comes from .claude/settings.local.json, launch unchanged`)
        return undefined
      }
    }

    const changed = adapter.launch(rules as Rules, { command: event.command, env: event.env }, ws.path)
    if (!changed) {
      orca.log(`profile "${name}" not applied to ${event.agent} in ${ws.path}: command shape not supported`)
      return undefined
    }
    orca.log(`profile "${name}" applied to ${event.agent} in ${ws.path} (terminal ${event.terminalId ?? '-'})`)
    return next({ ...event, command: changed.command, env: { ...changed.env, AGENT_PROFILE: name } })
  })
}
