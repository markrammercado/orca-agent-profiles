// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { Inventory, McpInventory } from './inventory'
export type { Inventory, McpInventory }
export type WorkspaceRow = { id: string; name: string; path: string }
/** A bot home folder (the mapping key), the bot's display name, and whether Orca still has the bot
 *  (`orca bot list`); null when that could not be asked. */
export type BotRow = { folder: string; name: string; live: boolean | null }
/** One folder whose .claude/settings.local.json the plugin owns entries in, or could not write. */
export type FileStatus = { folder: string; profile: string | null; error?: string }

declare module 'orca' {
  interface PluginRequests {
    /** Installed Claude plugins (every source) and loaded skills; cached until `rescan`. */
    inventory: { input: { rescan?: boolean; workspaceId?: string }; output: Inventory }
    /** MCP servers Claude would load (names and kinds only); cached until `rescan`. */
    mcpServers: { input: { rescan?: boolean; workspaceId?: string }; output: McpInventory }
    /** Every workspace and the focused one. */
    workspaces: { output: { workspaces: WorkspaceRow[]; currentId: string | null } }
    /** Bot home folders under ~/.orca/bots. */
    bots: { output: BotRow[] }
    /** Folders with a profile file, after a fresh sync. */
    files: { output: FileStatus[] }
  }
  interface PluginPanelEvents {
    /** Sent after every profile-file sync. */
    'files.changed': FileStatus[]
  }
}
