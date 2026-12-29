// What Claude Code has installed: every source of each plugin (from disk) and the skills it loads (from its init event).
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'

export type PluginEntry = { name: string; sources: string[] }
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

/** Starts `claude -p` without hooks or MCP and stops it at its init event, which lists the loaded plugins and skills. */
export function probeClaude(configDir: string, cwd: string, timeoutMs = 30000): Promise<{ plugins: string[]; skills: string[] }> {
  const tryAt = (i: number): Promise<{ plugins: string[]; skills: string[] }> =>
    new Promise((resolve, reject) => {
      const args = ['-p', '--output-format', 'stream-json', '--verbose', '--max-turns', '1', '--model', 'haiku',
        '--strict-mcp-config', '--settings', '{"disableAllHooks":true}', 'ok']
      const child = spawn(CLAUDE_PATHS[i], args, { cwd, env: { ...process.env, CLAUDE_CONFIG_DIR: configDir }, stdio: ['ignore', 'pipe', 'ignore'] })
      let buf = ''
      let done = false
      const finish = (fn: () => void) => {
        if (done) return
        done = true
        clearTimeout(timer)
        child.kill('SIGKILL') // stop before it answers the prompt
        fn()
      }
      const timer = setTimeout(() => finish(() => reject(new Error('claude gave no init event in time'))), timeoutMs)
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
          if (msg?.subtype === 'init')
            finish(() => resolve({ plugins: (msg.plugins ?? []).map((p: any) => String(p.source)), skills: (msg.skills ?? []).map(String) }))
        }
      })
      child.on('error', (err) =>
        finish(() => (i + 1 < CLAUDE_PATHS.length ? tryAt(i + 1).then(resolve, reject) : reject(new Error(`claude CLI not found (tried ${CLAUDE_PATHS.join(', ')}): ${String(err)}`))))
      )
      child.on('close', () => finish(() => reject(new Error('claude exited before its init event'))))
    })
  return tryAt(0)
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
