import { expect, test } from 'vitest'
import { fixtureWorld as world, sid } from './fixtures/load'
import { buildWorld, paseoAgentView, samePath, workspaceKey } from './view'

test('a row without an orca_session_id is counted, not boarded, and one conversation in two panes is one session', () => {
  const w = world()
  expect(w.unidentified).toBe(1)
  expect([...w.sessions.keys()].sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(sid).sort())
  expect(w.sessions.get(sid(7))).toMatchObject({ handle: 'term_00000007-0000-4000-8000-000000000000', listed: true })
})

test('workspaces keep the host list id, a branch without refs/heads and the project of their repo', () => {
  const w = world()
  const login = [...w.workspaces.values()].find((ws) => ws.path === '/w/app-login')
  expect(login).toMatchObject({ listId: 'identity:wt2:local:0a0a0a0a-0000-4000-8000-000000000002', branch: 'feat/login', projectName: 'app', title: 'feat-login' })
  const folder = w.workspaces.get('folder:f01d0000-0000-4000-8000-000000000000' as never)
  expect(folder).toMatchObject({ listId: 'folder:f01d0000-0000-4000-8000-000000000000', projectName: 'Notes', branch: null })
})

test('a folder project\'s id: selector is not taken for a workspace.list id', () => {
  const w = buildWorld({ worktrees: [{ worktreeId: 'r1::C:\\w\\home', repoId: 'r1', path: 'C:\\w\\home', address: { worktree: 'id:r1::C:\\w\\home' } }] },
    { repos: [{ id: 'r1', path: 'C:\\w\\home', displayName: 'home' }] }, 0)
  expect([...w.workspaces.values()][0].listId).toBeNull()
})

test('a Windows path is one folder whatever its case and slashes; other paths compare exactly', () => {
  expect(samePath('C:\\Users\\Me\\.board\\coordinator', 'c:/users/me/.board/coordinator/')).toBe(true)
  expect(samePath('/home/me/Board', '/home/me/board')).toBe(false)
})

test('only an inline raster icon is kept, so an isolated frame never fetches', () => {
  const projects = [...world().projects.values()]
  expect(projects.map((p) => [p.name, p.icon?.slice(0, 22) ?? null, p.remoteUrl])).toEqual([
    ['app', 'data:image/png;base64,', 'git@github.com:acme/app.git'],
    ['site', null, 'https://github.com/acme/site.git']
  ])
})

test('workspaceKey joins the CLI, event and host list forms of one workspace', () => {
  const cli = workspaceKey({ id: 'aaaa::C:\\W\\App\\', hostId: 'local' })
  expect(cli).toBe(workspaceKey({ id: 'identity:wt2:local:x', path: 'c:/w/app', hostId: 'local' }))
  expect(cli).toBe(workspaceKey({ id: 'aaaa::c:/w/app' }))
  expect(cli).not.toBe(workspaceKey({ id: 'aaaa::C:\\W\\App', hostId: 'ssh:box' }))
  expect(workspaceKey({ id: 'aaaa::/w/App' })).not.toBe(workspaceKey({ id: 'aaaa::/w/app' }))
  expect(workspaceKey({ id: 'folder:f1', path: '/w/notes' })).toBe('folder:f1')
  expect(workspaceKey({ id: 'identity:wt2:local:x' })).toBeNull()
})

test('in a workspace an Orca bot owns, a done session is closed whatever it left; a wait still asks a person and work still runs', () => {
  const agent = (n: number, state: 'done' | 'blocked' | 'working', outcome = 'success') => ({ paneKey: `tab-${n}:leaf`, orcaSessionId: `s${n}`, state,
    toolInput: null, stateStartedAt: 1, updatedAt: 1, hasLivePty: true, mainAgent: { outcome }, activity: { unread: true } })
  const w = buildWorld({ worktrees: [
    { worktreeId: 'r::/w/bot', repoId: 'r', path: '/w/bot', bot: ' helper-bot ', agents: [agent(1, 'done'), agent(2, 'done', 'failure'), agent(3, 'blocked'), agent(4, 'working')] },
    { worktreeId: 'r::/w/app', repoId: 'r', path: '/w/app', bot: ' ', agents: [agent(5, 'done')] }
  ] }, { repos: [{ id: 'r', path: '/w/app', displayName: 'app' }] }, 0)
  const view = (n: number) => {
    const s = w.sessions.get(`s${n}` as never)!
    return paseoAgentView(s, w.workspaces.get(s.worktree))
  }
  expect(w.workspaces.get('r::/w/bot' as never)!.bot).toBe('helper-bot')
  expect(w.workspaces.get('r::/w/app' as never)!.bot).toBeNull()
  expect(view(1)).toMatchObject({ status: 'closed', requiresAttention: false, attentionReason: null })
  expect(view(2)).toMatchObject({ status: 'closed', requiresAttention: false, attentionReason: null })
  expect(view(3)).toMatchObject({ status: 'running', attentionReason: 'permission', pendingPermissions: [expect.anything()] })
  expect(view(4)).toMatchObject({ status: 'running', activeTurn: { startedAt: expect.any(String) } })
  expect(view(5)).toMatchObject({ status: 'idle', requiresAttention: true, attentionReason: 'finished' })
})

test('the lane table: a wait is a pending permission per episode, a failure an error, unread a finished result, no PTY closed', () => {
  const w = world()
  const view = (n: number) => {
    const s = w.sessions.get(sid(n))!
    return paseoAgentView(s, w.workspaces.get(s.worktree))
  }
  expect(view(4)).toMatchObject({ status: 'running', attentionReason: 'permission', pendingPermissions: [{ id: expect.stringMatching(/@1795000004000$/), title: 'Bash', description: 'rm -rf build' }] })
  expect(view(5)).toMatchObject({ status: 'running', attentionReason: 'permission', pendingPermissions: [{ title: 'AskUserQuestion' }] })
  expect(view(3)).toMatchObject({ status: 'running', activeTurn: { startedAt: expect.any(String) }, pendingPermissions: [], backgroundWork: { count: 1 } })
  expect(view(6)).toMatchObject({ status: 'error', attentionReason: 'error' })
  expect(view(1)).toMatchObject({ status: 'idle', requiresAttention: true, attentionReason: 'finished' })
  expect(view(8)).toMatchObject({ status: 'closed', requiresAttention: false })
  expect(view(2)).toMatchObject({ status: 'idle', requiresAttention: false, attentionReason: null, model: null, provider: 'claude' })
  expect(view(9).archivedAt).not.toBeNull()
})
