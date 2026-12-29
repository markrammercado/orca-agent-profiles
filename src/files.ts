// The "profile files" route: merges a profile's Claude keys into <folder>/.claude/settings.local.json.
// Claude reads that file for every launch in the folder (bot chats, native chats, resumes, terminals),
// which the agent.launch.before hook cannot reach. Only entries this plugin wrote are ever removed.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'

/** Keys and entries the plugin wrote into one folder's file; `prev` keeps a value it replaced. `list`: the key
 *  holds an array and `own` are the JSON texts of the items the plugin added. */
export type Owned = { own: string[]; prev: Record<string, unknown>; createdKey: boolean; list?: true }
export type FileRecord = { profile: string; createdFile: boolean; keys: Record<string, Owned> }
/** What a profile wants in a folder's file: top-level key -> entries (for Claude: enabledPlugins, skillOverrides)
 *  or, for a key that holds an array, its items (deniedMcpServers). */
export type Desired = { profile: string; keys: Record<string, Record<string, unknown> | unknown[]> }

export const settingsFile = (folder: string) => `${folder}/.claude/settings.local.json`
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * Brings one folder's file from `record` (what the plugin owns now) to `desired` (undefined: own nothing).
 * Returns the new record (undefined when nothing is owned) or an error; on error the file is untouched.
 */
export function applyFolder(folder: string, record: FileRecord | undefined, desired: Desired | undefined): { record?: FileRecord; error?: string } {
  const path = settingsFile(folder)
  if (desired && !isDir(folder)) return { record, error: `folder does not exist: ${folder}` }
  const existed = existsSync(path)
  if (!existed && !desired) return {} // nothing to take back (the owner deleted the file or the folder)
  let obj: Record<string, unknown> = {}
  let before = ''
  if (existed) {
    try {
      before = readFileSync(path, 'utf8')
      const parsed = before.trim() ? JSON.parse(before) : {}
      if (!isObject(parsed)) throw new Error('not a JSON object')
      obj = parsed
    } catch (err) {
      return { record, error: `${path} is not readable JSON, left alone: ${err instanceof Error ? err.message : String(err)}` }
    }
  }
  for (const key of new Set([...Object.keys(record?.keys ?? {}), ...Object.keys(desired?.keys ?? {})])) {
    const list = record?.keys[key]?.list || Array.isArray(desired?.keys[key])
    if (key in obj && !(list ? Array.isArray(obj[key]) : isObject(obj[key])))
      return { record, error: `${path}: "${key}" is not ${list ? 'a list' : 'an object'}, left alone` }
  }

  // 1. Take back what the plugin wrote last time (restoring values it replaced).
  for (const [key, owned] of Object.entries(record?.keys ?? {})) {
    if (owned.list) {
      const items = [...((obj[key] as unknown[]) ?? [])]
      for (const id of owned.own) {
        // The last match: an equal item the owner added earlier in the list stays.
        const at = items.map((x) => JSON.stringify(x)).lastIndexOf(id)
        if (at >= 0) items.splice(at, 1)
      }
      if (items.length === 0 && (owned.createdKey || !(key in obj))) delete obj[key]
      else obj[key] = items
      continue
    }
    const entries = { ...((obj[key] as Record<string, unknown>) ?? {}) }
    for (const id of owned.own) {
      if (id in owned.prev) entries[id] = owned.prev[id]
      else delete entries[id]
    }
    if (owned.createdKey && Object.keys(entries).length === 0) delete obj[key]
    else obj[key] = entries
  }
  // 2. Write what the profile wants now, remembering what each entry replaced.
  let next: FileRecord | undefined
  if (desired) {
    next = { profile: desired.profile, createdFile: !existed || !!record?.createdFile, keys: {} }
    for (const [key, want] of Object.entries(desired.keys)) {
      if (Array.isArray(want)) {
        const items = (obj[key] as unknown[]) ?? []
        const has = new Set(items.map((x) => JSON.stringify(x)))
        const add = want.filter((x) => !has.has(JSON.stringify(x))) // the owner's own entry already does it
        if (!add.length) continue
        next.keys[key] = { own: add.map((x) => JSON.stringify(x)), prev: {}, createdKey: !(key in obj), list: true }
        obj[key] = [...items, ...add]
        continue
      }
      const ids = Object.keys(want)
      if (!ids.length) continue
      const entries = { ...((obj[key] as Record<string, unknown>) ?? {}) }
      const owned: Owned = { own: ids, prev: {}, createdKey: !(key in obj) }
      for (const id of ids) {
        if (id in entries) owned.prev[id] = entries[id]
        entries[id] = want[id]
      }
      obj[key] = entries
      next.keys[key] = owned
    }
  }

  const text = JSON.stringify(obj, null, 2) + '\n'
  try {
    if ((record?.createdFile || !existed) && Object.keys(obj).length === 0) {
      if (existed) unlinkSync(path) // a file the plugin created and that now holds nothing of the owner's
    } else if (text !== before) {
      mkdirSync(`${folder}/.claude`, { recursive: true })
      // Write then rename, so Claude never reads a half-written file.
      writeFileSync(`${path}.agent-profiles.tmp`, text)
      renameSync(`${path}.agent-profiles.tmp`, path)
    }
    if (desired) excludeFromGit(folder)
  } catch (err) {
    return { record, error: `could not write ${path}: ${err instanceof Error ? err.message : String(err)}` }
  }
  return { record: next }
}

export function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** The repository's shared git dir for a checkout or worktree folder, or null when it is not one. */
export function gitCommonDir(folder: string): string | null {
  const dotGit = `${folder}/.git`
  if (isDir(dotGit)) return dotGit
  if (!existsSync(dotGit)) return null
  const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))
  if (!m) return null
  const gitDir = abs(folder, m[1].trim())
  const common = existsSync(`${gitDir}/commondir`) ? readFileSync(`${gitDir}/commondir`, 'utf8').trim() : null
  return common ? abs(gitDir, common) : gitDir
}
const abs = (base: string, p: string) => (p.startsWith('/') ? p : `${base}/${p}`)

const EXCLUDE_LINE = '.claude/settings.local.json'
/** Keeps the file out of `git status`; .git/info/exclude is local to the clone and never committed. */
export function excludeFromGit(folder: string): void {
  const common = gitCommonDir(folder)
  if (!common) return
  const exclude = `${common}/info/exclude`
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : ''
  if (current.split('\n').some((l) => l.trim() === EXCLUDE_LINE || l.trim() === `/${EXCLUDE_LINE}`)) return
  mkdirSync(`${common}/info`, { recursive: true })
  appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}# added by the Agent Profiles Orca plugin\n${EXCLUDE_LINE}\n`)
}
