import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { createCli, type Runner } from '../orca/cli'
import { fakeOrca } from '../orca/fixtures/fake-orca'
import { fixturePulls } from '../orca/fixtures/load'
import { createFleet } from '../orca'
import { contribute } from './board'
import { rpcServer } from './rpc'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function setup() {
  const orca = fakeOrca([
    { id: 'bot-done', surface: 'terminal', state: 'done', unread: true, updatedAt: 1, handle: 'term_bot_done', title: 'Bot finished', project: 'acme', bot: 'helper-bot' },
    { id: 'bot-wait', surface: 'terminal', state: 'blocked', updatedAt: 1, handle: 'term_bot_wait', title: 'Bot asks', project: 'acme' },
    { id: 'bot-work', surface: 'chat', state: 'working', updatedAt: 1, title: 'Bot works', project: 'acme' },
    { id: 'own-done', surface: 'terminal', state: 'done', unread: true, updatedAt: 1, handle: 'term_own_done', title: 'Mine finished', project: 'site' }
  ])
  orca.say('bot-done', 'assistant', 'Which release should I tag?')
  orca.say('own-done', 'assistant', 'Done. The tests pass.')
  const calls: string[][] = []
  const runner: Runner = (args, ms) => { calls.push([...args]); return orca.runner(args, ms) }
  const dir = mkdtempSync(join(tmpdir(), 'board-bots-'))
  dirs.push(dir)
  const fleet = createFleet(createCli(runner), Date.now, { dataDir: dir })
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>()
  contribute(rpcServer((name, fn) => handlers.set(name, fn), fleet.paseo), fleet, dir, fixturePulls)
  const request = (name: string, input: unknown = {}) => handlers.get(name)!(input) as Promise<any>
  return { request, calls }
}

test('board.bot-sessions names every session in a bot-owned workspace with its bot, whatever its state', async () => {
  const { request } = setup()
  expect(await request('board.bot-sessions')).toEqual({ sessions: { 'bot-done': 'helper-bot', 'bot-wait': 'helper-bot', 'bot-work': 'helper-bot' } })
})

test('a finished bot session waits idle unread and uncounted; its permission wait is still my decision', async () => {
  const { request, calls } = setup()
  await request('board.scope', { kind: 'project', projectId: 'acme', enabled: true })
  await request('board.scope', { kind: 'project', projectId: 'site', enabled: true })
  const snap = await request('board.snapshot', { fresh: true })
  const lanes = Object.fromEntries(snap.sessions.map((s: any) => [s.id, s.lane]))
  expect(lanes).toEqual({ 'bot-done': 'idle', 'bot-wait': 'human', 'bot-work': 'running', 'own-done': 'review' })
  const read = calls.filter((c) => c[0] === 'agent' && c[1] === 'read').map((c) => c[2])
  expect(read).toContain('orca_session_id:own-done')
  expect(read).not.toContain('orca_session_id:bot-done')
  expect(await request('board.decision-count')).toEqual({ count: 1 })
})
