# Agent Profiles for Orca

An [Orca](https://github.com/stablyai/orca) plugin that gives Claude Code **profiles**: named sets of Claude plugins, skills and MCP servers to turn **off**. You give a profile to a workspace or a bot. Every Claude session started in that folder then loads only what the profile leaves on: bot chats, Orca's native chats, terminal agents and resumed chats.

Why: with hundreds of installed skills, an agent sees all of them, and some contradict each other. Every connected MCP server adds its tools on top. A "Frontend" profile can hide data-science and product skills, and a data warehouse MCP server, from a frontend worktree. A "Writing" profile can hide coding plugins from a bot that drafts texts.

## Requirements

- Orca with plugin support. The manifest asks for `>=1.4.248`; tested with Orca 1.4.324 and 1.4.326 on macOS.
- Claude Code (tested with 2.1.340 and 2.1.358; turning off MCP servers only with 2.1.358). Only Claude is supported for now. Each agent has its own adapter in `src/worker.ts`, so others can be added.
- Local workspaces only. SSH, WSL and remote runtimes are left unchanged. Windows is not supported (the code uses POSIX paths and quoting).

## Install

```sh
orca plugin install markrammercado/orca-agent-profiles
```

The plugin runs code, so the first run stops with `approval_required` (exit code 3). It lists the access below and the exact command to re-run with `--approve <fingerprint>`. Check the list before you approve. There are no version tags yet, so Orca installs the default branch, pinned to its commit.

**Enable only one copy at a time.** The plugin installed from Git and a copy loaded for development (`orca plugin dev watch`) count as two plugins to Orca, but both write the same `.claude` settings files. `orca plugin list` shows which copies you have; turn one off with `orca plugin disable <plugin-key>`.

## Access it asks for, and why

| Access | Why |
| --- | --- |
| `trusted-worker` (a Node.js process with your user's access) | It reads Claude's plugin folders, `.mcp.json` files and the bot folders in `~/.orca/bots`, writes `.claude/settings.local.json` or `.claude/settings.json` into mapped folders and `.git/info/exclude`, and runs `claude` and `orca bot list` locally. |
| `settings:own` | Profiles and mappings are stored in the plugin's own settings. |
| `workspace:read` | To list workspaces and find the folder of the focused one. |
| Hook `agent.launch.before` | To add the profile to terminal launches the folder file does not cover. |
| Hook `workspace.create.after` | To keep a profile out of a new workspace that shares its folder or repository with a workspace that has one. |
| Sidebar panel | The editor. |

Programs it runs on your machine:

- `claude -p ... ok` with hooks and MCP servers off, stopped at its first (`init`) event, to read which skills Claude loads. This happens when the panel first opens and on **Rescan installed**. It may still send one small request to the model before it is stopped.
- `claude -p` again, about four short starts, to list the MCP servers. No prompt is sent, so there is no model request. Your own servers and your plugins' servers start for a few seconds, as in any new chat; servers from a project's `.mcp.json` are listed from that file and **not** started.
- `orca bot list --json`, to tell which bot folders still belong to a bot.

The plugin keeps, stores and shows only the names and kinds of MCP servers. Claude's answer and the files it reads names from (`.mcp.json`, a bot's `.orca/bot-tools.json`) can also hold addresses, headers or keys; those are dropped right away and never logged.

Nothing is sent anywhere else.

## Using the panel

Open **Agent Profiles** in Orca's right sidebar (bot icon).

1. **Profiles** (bottom card): type a name and press **Create**, then pick it under **Edit profile**.
   - **Claude plugins turned off**: click a row to turn that plugin off, and click again to turn it on. A ✓ in the **Off** column and the count in the title show what is off. A plugin is turned off in every source it is installed from (marketplaces, claude.ai `@synced`, `@skills-dir`).
   - **Skills turned off**: filter, then click skills the same way.
   - **MCP servers turned off**: click servers the same way, or filter by name or kind. The **Kind** column says where a server comes from: `user`, `local` (your own, this folder only), `project` (`.mcp.json`), `plugin` or `claude.ai` (connectors).
     - Servers of a plugin that the profile turns off show ✓ and "off with plugin …". The plugin's row controls them.
     - `(duplicate)` marks a second copy of a server, for example a connector that a plugin brings too. Claude hides it until the other copy is off, so turn off both.
     - `not found here` marks a server in the profile that this scan did not see.
   - **Rescan installed** reads all lists again after you install or remove something. The trash icon deletes a profile (it asks first) and removes it from every workspace and bot.
2. **This workspace**: give the focused workspace a profile, or **No profile**.
3. **Workspaces with a profile**: every workspace mapping. Remove one with ×, or assign a profile to another workspace.
4. **Bots**: the bots Orca has, with the end of their folder path. Pick a profile per bot. If Orca cannot be asked for its bots, every folder in `~/.orca/bots` is shown with a warning, and bots with the same name are marked.
   - Orca keeps a deleted bot's folder. A deleted bot that still has a profile is listed under **Bots no longer in Orca**; × removes the profile, and the plugin then takes its entries out of that folder's file.
5. **Profile files**: every folder whose settings file holds a profile, with its bot or workspace name. Errors show in red, for example a file that is not valid JSON, which the plugin leaves alone.

Everything is stored in the plugin's settings (Orca Settings → Plugins → Agent Profiles), so you can also edit it there. The panel never overwrites settings it cannot parse. Do not edit `managedFiles`: the plugin keeps its own record there.

## How a profile reaches Claude

- **Folder file.** For each mapped bot home and local workspace, the plugin merges `enabledPlugins` (`"<plugin>@<source>": false`) and `skillOverrides` (`"<skill>": "off"`) into `<folder>/.claude/settings.local.json` (a repository's main checkout: `settings.json`, see below). For MCP servers it adds `{"serverName": "<name>"}` entries to the `deniedMcpServers` list there.
  - It keeps every other key and entry. It records what it wrote, including any value it replaced, and takes back only that when the mapping is removed or the profile changes.
  - It deletes the file only if it created the file and nothing else is left in it.
  - In a Git checkout or worktree it adds the file it writes to `.git/info/exclude`, so `git status` stays clean.
  - Orca starts Claude with `--setting-sources=user,project,local`, so every Claude launch in that folder reads the file.
- **New workspaces have no profile.** Only a workspace you assign one to has it. A chat without a project gets its own folder and is such a workspace too.
- **A repository's main checkout.** Claude applies the `settings.local.json` of the main checkout in all its worktrees (seen with 2.1.358), so there the profile goes into `.claude/settings.json`, which counts only in the folder itself. If the project already has its own `settings.json`, the plugin leaves that alone and uses `settings.local.json`, but only while all the repository's workspaces in Orca have the same profile.
- **Workspaces that share a folder.** Orca can open several workspaces on one folder, and Claude cannot tell them apart. Unless all of them have the same profile, no file is written: the assigned ones get the profile in new terminals, not in chats, and the panel says so. After you remove such a workspace, open the panel once so the file is written again.
- **Terminal flag.** If a terminal launch is in a mapped workspace whose file could not be written, the profile is passed as a `--settings` flag instead. It is never applied twice.

### MCP servers: what can be turned off

Checked with Claude Code 2.1.358, started with the setting sources Orca uses, by comparing what Claude loads with and without the entry. `local` servers were checked in a separate test configuration. The plugin servers in the test were not signed in, so there the server was seen to go, but it had no tools to compare.

| Server | Turned off by the profile |
| --- | --- |
| Your own (`user` and `local` scope) | Yes |
| Project (`.mcp.json`) | Yes |
| From a Claude plugin (`plugin:<plugin>:<server>`) | Yes, one by one or with the plugin |
| claude.ai connectors (`claude.ai <name>`) | Yes, one by one |
| A bot's own tools (`orca bot tools add`) | No, on purpose (see below) |
| Tools built into Claude Code or its host | No, they are not listed |

**Bots.** Orca keeps a bot's own tools apart and passes them to Claude at launch, on top of everything the bot gets from your Claude setup. The profile turns off servers from your setup only. **The bot's own tools win**: if one has the same name as a server in the profile, the plugin leaves that name out of the bot's file. The plugin never changes Orca's bot configuration. After you add a tool with such a name to a bot, open the panel once so its file is updated. This was checked with a stand-in tool, not with a real bot's.

### Example: a frontend worktree

1. Create a profile "Frontend" and turn off the data-science and product-management plugins and any backend skills and MCP servers you do not want.
2. Focus your project's worktree and pick **Frontend** under **This workspace**.
3. `<worktree>/.claude/settings.local.json` now holds those entries, and that file name is in the repository's `.git/info/exclude`.
4. The next Claude chat or terminal started in that worktree does not load them. Worktrees you create later start with no profile.

## Limits

- **A profile belongs to a folder, not to a chat.** All chats in a workspace or bot share it, and workspaces on one folder cannot have different profiles in chats. Choosing a profile per native chat needs a launch hook for native chats in Orca: https://github.com/stablyai/orca/issues/43729
- **Running chats keep what they started with.** A new or resumed chat reads the profile as it is then.
- **Profiles only turn things off.** A plugin, skill or MCP server installed later is on until you add it to the profile. A plugin picked by name covers sources added later, after the next sync (opening the panel, changing settings, or a worker restart).
- **MCP servers are matched by name.** A renamed server is on again, and a different server with the same name is off too. This is a way to keep an agent focused, not a security control.
- The MCP list is read for the focused workspace's folder. `local` and `project` servers of other folders are not in it, and a `local` server the profile already turns off in that folder shows as `not found here`. If a `.mcp.json` is not valid JSON, all project-level settings are left out of the scan.
- MCP servers set up in Orca itself (`orca mcp list`) are not listed as such. One with the same name as a server in the profile may be off too.
- Not checked:
  - A workspace that is a subfolder of a Git repository (Claude may look for `.claude/` at the repository root).
  - A worktree where `.claude/settings.local.json` is tracked in Git (the plugin would change a tracked file).
  - Skills from a bot's linked projects with a real linked project. The same mechanism was checked with a test `--add-dir` folder.
  - MCP servers in a chat that Orca itself started in a mapped worktree. Claude was started by hand there, with Orca's flags.
  - MCP servers with a real bot that has its own tools, and servers set up in Orca itself.
  - Clicks in the real panel, apart from the MCP server list, which has been used there. The test kit covers the rest.
- `/skills` does not work inside Orca's chats. To see what a chat loaded, read the `skill_listing` entry in its Claude transcript.

## Development

```sh
orca plugin dev watch . --check --shot .orca/shots   # load from this folder and reload on save
orca plugin test .                                    # unit and panel tests
orca plugin check .                                   # renders the panel scenarios in src/panel.check.ts
orca plugin validate .
npx -p typescript tsc -p .                            # type check (the build never type-checks)
orca plugin dev request . files                       # call a worker handler
scripts/probe-claude.sh --settings '<json>'           # count the plugins and skills Claude loads
```

Code: `src/worker.ts` (hooks, sync, adapters), `src/files.ts` (the settings-file merge), `src/inventory.ts` (installed plugins, skills and MCP servers, the bot list), `src/panel.tsx` (the panel).
