// The few Node APIs the worker uses; the worker template ships no @types/node.
declare module 'node:fs' {
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function readdirSync(path: string): string[]
  export function existsSync(path: string): boolean
  export function statSync(path: string): { isDirectory(): boolean }
  export function writeFileSync(path: string, data: string): void
  export function appendFileSync(path: string, data: string): void
  export function renameSync(from: string, to: string): void
  export function realpathSync(path: string): string
  export function unlinkSync(path: string): void
  export function mkdirSync(path: string, opts?: { recursive?: boolean }): void
  export function mkdtempSync(prefix: string): string
  export function rmSync(path: string, opts?: { recursive?: boolean; force?: boolean }): void
}
declare module 'node:child_process' {
  export function execFileSync(cmd: string, args: string[], opts?: { cwd?: string; stdio?: unknown }): unknown
  export function spawn(
    cmd: string,
    args: string[],
    opts: { cwd?: string; env?: Record<string, string | undefined>; stdio?: unknown[] }
  ): {
    stdout: { on(ev: 'data', cb: (chunk: unknown) => void): void }
    stdin: { write(data: string): void; on(ev: 'error', cb: (err: unknown) => void): void } | null
    on(ev: 'error' | 'close', cb: (arg: unknown) => void): void
    kill(signal?: string): void
  }
}
declare const process: { platform: string; env: Record<string, string | undefined> }
