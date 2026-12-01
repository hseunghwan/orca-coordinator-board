// The coordinator's own report questions: a coordinator outside the managed projects (the coordinator home)
// still puts its question on the board, a second question never replaces an open one, and answering closes
// only the question that was answered.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { createCli } from '../orca/cli'
import { fakeOrca } from '../orca/fixtures/fake-orca'
import { createFleet } from '../orca'
import { contribute } from './board'
import { rpcServer } from './rpc'
import { NoteStore } from '../paseo/server/notes'
import { PreferenceStore } from '../paseo/server/preferences'
import { recordReport } from './coordinator'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function setup() {
  const orca = fakeOrca([
    { id: 'coord', surface: 'terminal', state: 'done', updatedAt: 1, handle: 'term_c', title: 'Coordinator', project: 'ops' },
    { id: 'writer', surface: 'terminal', state: 'done', updatedAt: 1, handle: 'term_w', title: 'Writer', project: 'acme' }
  ])
  orca.say('coord', 'assistant', 'I put my questions on the board.')
  const dir = mkdtempSync(join(tmpdir(), 'board-coordinator-card-'))
  dirs.push(dir)
  const fleet = createFleet(createCli(orca.runner), Date.now, { dataDir: dir, sleep: async () => {}, mailSender: async () => 'term_board' })
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const board = contribute(rpcServer((name, fn) => handlers.set(name, fn), fleet.paseo), fleet, dir)
  const request = async (name: string, input: unknown = {}) => { fleet.invalidate(); return handlers.get(name)!(input) as Promise<any> }
  const ask = (text: string) => board.command('report', { kind: 'question', text }, 'coord')
  const card = async () => (await request('board.snapshot', { fresh: true })).sessions.find((s: any) => s.id === 'coord')
  /** A coordinator the board started in its own home: chosen, but outside the managed projects. */
  const choose = () => new PreferenceStore(join(dir, 'scope.json')).change(scope => {
    scope.projects = ['acme']
    scope.coordinator = 'coord'
    scope.createdCoordinator = { id: 'coord', previous: null, workspaceId: 'ops::/w/ops', config: { provider: 'claude' } }
  })
  return { orca, board, request, ask, card, choose, dir }
}

test('an unmanaged coordinator question is a decision card on the board, the sidebar and the count', async () => {
  const f = setup()
  f.choose()
  expect(await f.card()).toBeUndefined()
  expect(await f.ask('Which release goes first?')).toEqual({ text: 'Reported on your own Coordinator Board card.' })
  const own = await f.card()
  expect(own).toMatchObject({ projectId: 'ops', decision: { source: 'agent-note', question: 'Which release goes first?' } })
  expect((await f.request('board.focus-cards')).cards.map((c: any) => c.headline)).toContain('Which release goes first?')
})

test('a second question is refused while the first is open, and an answer closes only that one', async () => {
  const f = setup()
  f.choose()
  expect((await f.ask('First question?')).isError).toBeUndefined()
  for (const kind of ['question', 'review', 'done'] as const) {
    const refused = await f.board.command('report', { kind, text: 'Something else' }, 'coord')
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('still open') })
  }
  const notes = JSON.parse(readFileSync(join(f.dir, 'notes.json'), 'utf8')).notes
  expect(notes).toEqual([expect.objectContaining({ sessionId: 'coord', text: 'First question?', revision: 1 })])

  const open = await f.card()
  await f.request('board.send-decision', { projectId: open.projectId, sessionId: 'coord', recipientId: 'coord', version: open.decision.version,
    action: 'reply', text: 'Ship the fix first.', requestKey: 'send-000000101' })
  expect(await f.card()).toBeUndefined()

  expect((await f.ask('Second question?')).isError).toBeUndefined()
  expect(await f.card()).toMatchObject({ decision: { source: 'agent-note', question: 'Second question?' } })
})

test('a stored notes.json from before still reads, and its open agent question holds the card', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-coordinator-notes-'))
  dirs.push(dir)
  const path = join(dir, 'notes.json')
  const store = new NoteStore(path)
  store.update({ sessionId: 'worker', kind: 'question', text: 'Which title?', expectedRevision: 0 }, 'agent')
  const reopened = new NoteStore(path)
  expect(recordReport(reopened, 'worker', { kind: 'question', text: 'Another?' })).toMatchObject({ isError: true })
  // An answered question frees the card for the next report.
  expect(recordReport(reopened, 'worker', { kind: 'question', text: 'Another?' }, { worker: { version: 'v', noteRevision: 1 } }))
    .toEqual({ text: 'Reported on your own Coordinator Board card.' })
  expect(reopened.visible(new Set(['worker'])).worker).toMatchObject({ text: 'Another?', revision: 2 })
})
