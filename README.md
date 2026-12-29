# Agent Profiles for Orca

An [Orca](https://github.com/stablyai/orca) plugin that gives Claude Code **profiles**: named sets of Claude plugins and skills to turn **off**. You give a profile to a workspace or a bot. Every Claude session started in that folder then loads only what the profile leaves on: bot chats, Orca's native chats, terminal agents and resumed chats.

Why: with hundreds of installed skills, an agent sees all of them, and some contradict each other. A "Frontend" profile can hide data-science and product skills from a frontend worktree. A "Writing" profile can hide coding plugins from a bot that drafts texts.

## Requirements

- Orca with plugin support. The manifest asks for `>=1.4.248`; tested with Orca 1.4.324 on macOS.
- Claude Code (tested with 2.1.340 and 2.1.358). Only Claude is supported for now. Each agent has its own adapter in `src/worker.ts`, so others can be added.
- Local workspaces only. SSH, WSL and remote runtimes are left unchanged. Windows is not supported (the code uses POSIX paths and quoting).

## Install

```sh
orca plugin install markrammercado/orca-agent-profiles
```

The plugin runs code, so the first run stops with `approval_required` (exit code 3). It lists the access below and the exact command to re-run with `--approve <fingerprint>`. Check the list before you approve. There are no version tags yet, so Orca installs the default branch, pinned to its commit.

## Access it asks for, and why

| Access | Why |
| --- | --- |
| `trusted-worker` (a Node.js process with your user's access) | It reads Claude's plugin folders, writes `.claude/settings.local.json` into mapped folders and `.git/info/exclude`, and runs `claude` and `orca bot list` locally. |
| `settings:own` | Profiles and mappings are stored in the plugin's own settings. |
| `workspace:read` | To list workspaces and find the folder of the focused one. |
| Hook `agent.launch.before` | To add the profile to terminal launches the folder file does not cover. |
| Hook `workspace.create.after` | To give a new worktree its project's profile. |
| Sidebar panel | The editor. |

Programs it runs on your machine:

- `claude -p ... ok` with hooks and MCP servers off, stopped at its first (`init`) event, to read which skills Claude loads. This happens when the panel first opens and on **Rescan installed**. It may still send one small request to the model before it is stopped.
- `orca bot list --json`, to tell which bot folders still belong to a bot.

Nothing is sent anywhere else.

## Using the panel

Open **Agent Profiles** in Orca's right sidebar (bot icon).

1. **Profiles** (bottom card): type a name and press **Create**, then pick it under **Edit profile**.
   - **Claude plugins turned off**: click a row to turn that plugin off, and click again to turn it on. A ✓ in the **Off** column and the count in the title show what is off. A plugin is turned off in every source it is installed from (marketplaces, claude.ai `@synced`, `@skills-dir`).
   - **Skills turned off**: filter, then click skills the same way.
   - **Rescan installed** reads both lists again after you install or remove something. The trash icon deletes a profile (it asks first) and removes it from every workspace and bot.
2. **This workspace**: give the focused workspace a profile, or **No profile**.
3. **Workspaces with a profile**: every workspace mapping. Remove one with ×, or assign a profile to another workspace.
4. **Bots**: the bots Orca has, with the end of their folder path. Pick a profile per bot. If Orca cannot be asked for its bots, every folder in `~/.orca/bots` is shown with a warning, and bots with the same name are marked.
   - Orca keeps a deleted bot's folder. A deleted bot that still has a profile is listed under **Bots no longer in Orca**; × removes the profile, and the plugin then takes its entries out of that folder's file.
5. **Profile files**: every folder whose settings file holds a profile, with its bot or workspace name. Errors show in red, for example a file that is not valid JSON, which the plugin leaves alone.

Everything is stored in the plugin's settings (Orca Settings → Plugins → Agent Profiles), so you can also edit it there. The panel never overwrites settings it cannot parse. Do not edit `managedFiles`: the plugin keeps its own record there.

## How a profile reaches Claude

- **Folder file.** For each mapped bot home and local workspace, the plugin merges `enabledPlugins` (`"<plugin>@<source>": false`) and `skillOverrides` (`"<skill>": "off"`) into `<folder>/.claude/settings.local.json`.
  - It keeps every other key and entry. It records what it wrote, including any value it replaced, and takes back only that when the mapping is removed or the profile changes.
  - It deletes the file only if it created the file and nothing else is left in it.
  - In a Git checkout or worktree it adds `.claude/settings.local.json` to `.git/info/exclude`, so `git status` stays clean.
  - Orca starts Claude with `--setting-sources=user,project,local`, so every Claude launch in that folder reads the file.
- **New worktrees.** When Orca creates a worktree and the project's other mapped workspaces all use one profile, the new worktree is mapped to it and gets the file.
- **Terminal flag.** If a terminal launch is in a mapped workspace whose file could not be written, the profile is passed as a `--settings` flag instead. It is never applied twice.

### Example: a frontend worktree

1. Create a profile "Frontend" and turn off the data-science and product-management plugins and any backend skills you do not want.
2. Focus your project's worktree and pick **Frontend** under **This workspace**.
3. `<worktree>/.claude/settings.local.json` now holds those entries, and the line `.claude/settings.local.json` is in the repository's `.git/info/exclude`.
4. The next Claude chat or terminal started in that worktree does not load them. Worktrees you create later in the same project get **Frontend** too.

## Limits

- **A profile belongs to a folder, not to a chat.** All chats in a workspace or bot share it. Choosing a profile per native chat needs a launch hook for native chats in Orca: https://github.com/stablyai/orca/issues/43729
- **Running chats keep what they started with.** A new or resumed chat reads the profile as it is then.
- **Profiles only turn things off.** A plugin or skill installed later is on until you add it to the profile. A plugin picked by name covers sources added later, after the next sync (opening the panel, changing settings, or a worker restart).
- Not checked:
  - A workspace that is a subfolder of a Git repository (Claude may look for `.claude/` at the repository root).
  - A worktree where `.claude/settings.local.json` is tracked in Git (the plugin would change a tracked file).
  - Skills from a bot's linked projects with a real linked project. The same mechanism was checked with a test `--add-dir` folder.
  - Clicking in the panel is covered by the test kit, not by a recorded click in Orca.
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

Code: `src/worker.ts` (hooks, sync, adapters), `src/files.ts` (the settings-file merge), `src/inventory.ts` (installed plugins and skills, the bot list), `src/panel.tsx` (the panel).
