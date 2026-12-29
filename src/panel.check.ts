// `orca plugin check` renders the panel once per scenario with the real worker on a fresh host.
import { defineCheck } from 'orca/testing'

const results = {
  'workspace.list': { workspaces: [{ id: 'w1', kind: 'folder', name: 'My project', path: '/p/dev', branch: null, hostId: 'local' }], truncated: false },
  'workspace.readContext': { workspaceId: 'w1', branch: '', displayName: 'My project', terminals: [] }
}

export default defineCheck({
  empty: { settings: { profiles: '{}', workspaceProfiles: '{}' }, results },
  'one profile': {
    settings: {
      profiles: JSON.stringify({ Engineer: { claude: { disablePlugins: ['product-management', 'data'], disableSkills: ['dataviz', 'pdf'], disableMcpServers: ['docs', 'claude.ai Example'] } } }),
      workspaceProfiles: '{"w1":"Engineer"}'
    },
    results
  },
  // Mapped bot folders that do not exist: the Bots card lists them and the files card shows the error.
  'bots and files': {
    settings: {
      profiles: JSON.stringify({ Engineer: {} }),
      workspaceProfiles: '{}',
      botProfiles: JSON.stringify({ '/nonexistent/bots/helper': 'Engineer', '/nonexistent/bots/old': 'Gone' })
    },
    results
  },
  'broken JSON': { settings: { profiles: '{oops', workspaceProfiles: '{}' }, results }
})
