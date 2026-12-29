// What Claude Code has installed: every source of each plugin (from disk), the skills it
// loads (from its init event) and its MCP servers (names and kinds only).
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'

export type PluginEntry = { name: string; sources: string[] }
/** An MCP server by name and where it comes from; `duplicate`: Claude loads it only when another server for the same address is off. */
export type McpEntry = { name: string; kind: string; duplicate?: boolean }
export type McpInventory = { servers: McpEntry[]; error?: string }
export type Inventory = { configDir: string; plugins: PluginEntry[]; skills: string[]; error?: string }

const home = () => process.env.HOME ?? ''
const readJson = (p: string): any => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}
const dirs = (p: string) => {
  try {
    return readdirSync(p).filter((d) => !d.startsWith('.') && !d.endsWith('.json'))
  } catch {
    return []
  }
}

/** Orca's selected Claude account dir (what terminal agents get as CLAUDE_CONFIG_DIR), else the default. */
export function claudeConfigDir(): string {
  try {
    const p = readFileSync(`${home()}/Library/Application Support/orca/claude-profiles/selected-host`, 'utf8').trim()
    if (p && existsSync(p)) return p
  } catch {}
  return process.env.CLAUDE_CONFIG_DIR || `${home()}/.claude`
}

/** name -> every `name@source` on disk: marketplace installs, claude.ai `@synced` copies, `@skills-dir` plugins. */
export function scanPluginSources(configDirs: string[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  const add = (name: string, id: string) => (out.get(name) ?? out.set(name, new Set()).get(name)!).add(id)
  for (const dir of new Set(configDirs)) {
    for (const id of Object.keys(readJson(`${dir}/plugins/installed_plugins.json`)?.plugins ?? {})) add(id.split('@')[0], id)
    for (const account of dirs(`${dir}/plugins/synced`))
      for (const d of dirs(`${dir}/plugins/synced/${account}`)) {
        // Synced folders can be ids or carry a ~gN generation suffix; plugin.json has the real name.
        const name = readJson(`${dir}/plugins/synced/${account}/${d}/.claude-plugin/plugin.json`)?.name ?? d.replace(/~g\d+$/, '')
        add(name, `${name}@synced`)
      }
    for (const d of dirs(`${dir}/skills`)) {
      const name = readJson(`${dir}/skills/${d}/.claude-plugin/plugin.json`)?.name
      if (name) add(name, `${name}@skills-dir`)
    }
  }
  return out
}

const CLAUDE_PATHS = ['claude', `${home()}/.local/bin/claude`, '/opt/homebrew/bin/claude', '/usr/local/bin/claude']

type Stream<T> = { send: (msg: unknown) => void; finish: (value: T) => void }

/** Runs `claude -p` with stream-json output in `cwd` until `onMessage` (or `onStart`) finishes it, then stops it. */
function claudeStream<T>(configDir: string, cwd: string, args: string[], timeoutMs: number, onMessage: (msg: any, s: Stream<T>) => void, onStart?: (s: Stream<T>) => void): Promise<T> {
  const tryAt = (i: number): Promise<T> =>
    new Promise((resolve, reject) => {
      const child = spawn(CLAUDE_PATHS[i], ['-p', '--output-format', 'stream-json', '--verbose', ...args], {
        cwd,
        env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
        stdio: [onStart ? 'pipe' : 'ignore', 'pipe', 'ignore']
      })
      let buf = ''
      let done = false
      const finish = (fn: () => void) => {
        if (done) return
        done = true
        clearTimeout(timer)
        // SIGTERM lets Claude stop the MCP servers it started; without any, stop it before it answers the prompt.
        child.kill(onStart ? 'SIGTERM' : 'SIGKILL')
        fn()
      }
      const stream: Stream<T> = {
        send: (msg) => void (done || child.stdin?.write(JSON.stringify(msg) + '\n')),
        finish: (value) => finish(() => resolve(value))
      }
      const timer = setTimeout(() => finish(() => reject(new Error('claude did not answer in time'))), timeoutMs)
      child.stdout.on('data', (chunk) => {
        buf += String(chunk)
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl)
          buf = buf.slice(nl + 1)
          let msg: any
          try {
            msg = JSON.parse(line)
          } catch {
            continue
          }
          onMessage(msg, stream)
        }
      })
      child.stdin?.on('error', () => {}) // a claude that already exited: 'close' reports it
      child.on('error', (err) =>
        finish(() => (i + 1 < CLAUDE_PATHS.length ? tryAt(i + 1).then(resolve, reject) : reject(new Error(`claude CLI not found (tried ${CLAUDE_PATHS.join(', ')}): ${String(err)}`))))
      )
      child.on('close', () => finish(() => reject(new Error('claude exited before it answered'))))
      onStart?.(stream)
    })
  return tryAt(0)
}

/** Starts `claude -p` without hooks or MCP and stops it at its init event, which lists the loaded plugins and skills. */
export function probeClaude(configDir: string, cwd: string, timeoutMs = 30000): Promise<{ plugins: string[]; skills: string[] }> {
  const args = ['--max-turns', '1', '--model', 'haiku', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}', 'ok']
  return claudeStream(configDir, cwd, args, timeoutMs, (msg, s) => {
    if (msg?.subtype === 'init') s.finish({ plugins: (msg.plugins ?? []).map((p: any) => String(p.source)), skills: (msg.skills ?? []).map(String) })
  })
}

/** Names in the `.mcp.json` files Claude reads for a folder (its own and every parent's); `unreadable` when one does not parse. */
export function projectMcpNames(folder: string): { names: string[]; unreadable: boolean } {
  const names = new Set<string>()
  let unreadable = false
  for (let dir = folder.replace(/\/+$/, ''); ; dir = dir.slice(0, dir.lastIndexOf('/'))) {
    const file = `${dir}/.mcp.json`
    if (existsSync(file)) {
      const json = readJson(file)
      if (!json) unreadable = true
      for (const name of Object.keys(json?.mcpServers ?? {})) names.add(name)
    }
    if (!dir.includes('/')) return { names: [...names], unreadable }
  }
}

/** One Claude start: its `mcp_status` answer (no prompt is sent, so no model request), names and scopes only. */
function mcpStatus(configDir: string, cwd: string, sources: string, settings: Record<string, unknown>): Promise<{ name: string; scope: string }[]> {
  const args = ['--input-format', 'stream-json', '--no-session-persistence', `--setting-sources=${sources}`, '--settings', JSON.stringify({ disableAllHooks: true, ...settings })]
  const ask = (s: Stream<{ name: string; scope: string }[]>) => s.send({ type: 'control_request', request_id: 'mcp', request: { subtype: 'mcp_status' } })
  const started = Date.now()
  let seen = ''
  let since = started
  return claudeStream<{ name: string; scope: string }[]>(configDir, cwd, args, 20000, (msg, s) => {
    if (msg?.type !== 'control_response' || msg.response?.request_id !== 'mcp') return
    const list = msg.response.response?.mcpServers
    if (Array.isArray(list)) {
      // The answer also carries each server's config: only the name and scope are kept.
      const servers = list.map((x: any) => ({ name: String(x?.name), scope: String(x?.scope ?? '') }))
      const names = JSON.stringify(servers.map((x) => x.name).sort())
      if (names !== seen) [seen, since] = [names, Date.now()]
      // shortcut: claude.ai connectors arrive a moment after the start and nothing marks the list complete, so it
      // counts as complete once unchanged for 1.5 s; on a very slow network, Rescan finds the rest.
      if (Date.now() - started > 2500 && Date.now() - since > 1500) return s.finish(servers)
    }
    setTimeout(() => ask(s), 300)
  }, (s) => {
    s.send({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } })
    ask(s)
  })
}

const kindOf = (name: string, scope: string) => (scope === 'claudeai' ? 'claude.ai' : name.startsWith('plugin:') ? 'plugin' : scope || 'other')

/**
 * Every MCP server Claude would load in a folder, whatever a profile there turns off.
 * - `.mcp.json` servers are read from disk and never started: `claude -p` starts them without asking for approval.
 * - Claude hides a server that points to the same address as another one, and loads it once that other one is off.
 *   So it is asked again with everything found so far denied, until nothing new shows up.
 * - The local settings layer (where the profile is) is left out, except in a last round for local-scope servers.
 */
export async function probeMcpServers(configDir: string, cwd: string, status = mcpStatus): Promise<McpEntry[]> {
  const project = projectMcpNames(cwd)
  const sources = project.unreadable ? 'user' : 'user,project'
  const found = new Map<string, McpEntry>(project.names.map((name) => [name, { name, kind: 'project' }]))
  const ask = async (src: string, first: boolean) => {
    const before = found.size
    const deniedMcpServers = first ? [] : [...found.keys()].map((serverName) => ({ serverName }))
    for (const { name, scope } of await status(configDir, cwd, src, { disabledMcpjsonServers: project.names, deniedMcpServers }))
      if (!found.has(name)) found.set(name, { name, kind: kindOf(name, scope), ...(first || scope === 'local' ? {} : { duplicate: true }) })
    return found.size > before
  }
  await ask(sources, true)
  for (let i = 0; i < 3 && (await ask(sources, false)); i++);
  // With an unreadable .mcp.json its servers cannot be held back by name, so the project layer stays out here too.
  await ask(`${sources},local`, false)
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** Names of a bot's own tools (`orca bot tools`), which Orca keeps in the bot's home; [] for any other folder. */
export function botToolNames(folder: string): string[] {
  const servers = readJson(`${folder}/.orca/bot-tools.json`)?.servers
  return Array.isArray(servers) ? servers.map((s: any) => s?.name).filter((n: unknown): n is string => typeof n === 'string') : []
}

/** Disk sources plus what the probe saw loaded; Claude's own `@builtin` plugins are left out. */
export function mergeInventory(configDir: string, disk: Map<string, Set<string>>, probe: { plugins: string[]; skills: string[] } | null, error?: string): Inventory {
  const all = new Map([...disk].map(([k, v]) => [k, new Set(v)]))
  for (const id of probe?.plugins ?? []) {
    const name = id.split('@')[0]
    if (!id.endsWith('@builtin')) (all.get(name) ?? all.set(name, new Set()).get(name)!).add(id)
  }
  const plugins = [...all].map(([name, s]) => ({ name, sources: [...s].sort() })).sort((a, b) => a.name.localeCompare(b.name))
  return { configDir, plugins, skills: [...new Set(probe?.skills ?? [])].sort(), ...(error ? { error } : {}) }
}

const ORCA_PATHS = ['orca', '/Applications/Orca.app/Contents/Resources/bin/orca']

/**
 * Ids of the bots that exist in Orca, from `orca bot list --json` (the plugin API has no bot list, and a
 * deleted bot's home folder and bot.json stay on disk). Null when the CLI cannot answer.
 */
export function orcaBotIds(timeoutMs = 15000): Promise<Set<string> | null> {
  const tryAt = (i: number): Promise<Set<string> | null> =>
    new Promise((resolve) => {
      const child = spawn(ORCA_PATHS[i], ['bot', 'list', '--json'], { env: process.env, stdio: ['ignore', 'pipe', 'ignore'] })
      let out = ''
      let done = false
      const finish = (v: Set<string> | null | 'next') => {
        if (done) return
        done = true
        clearTimeout(timer)
        if (v === 'next') return void (i + 1 < ORCA_PATHS.length ? tryAt(i + 1).then(resolve) : resolve(null))
        resolve(v)
      }
      const timer = setTimeout(() => (child.kill('SIGKILL'), finish(null)), timeoutMs)
      child.stdout.on('data', (c) => (out += String(c)))
      child.on('error', () => finish('next'))
      child.on('close', () => {
        try {
          const bots = JSON.parse(out)?.result?.bots
          finish(Array.isArray(bots) ? new Set(bots.map((b: any) => String(b?.id))) : null)
        } catch {
          finish(null)
        }
      })
    })
  return tryAt(0)
}
