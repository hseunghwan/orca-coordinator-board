import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { createCli } from '../orca/cli'
import { fakeOrca } from '../orca/fixtures/fake-orca'
import { createFleet } from '../orca'
import { coordinatorAddress, publishCoordinatorAddress } from './coordinator-address'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'board-address-')); dirs.push(dir); return dir }

async function world() {
  const orca = fakeOrca([
    { id: 'coord', surface: 'terminal', state: 'done', updatedAt: 1, handle: 'term_coord', project: 'acme' },
    { id: 'gone', surface: 'terminal', state: 'done', updatedAt: 1, handle: 'term_gone', livePty: false, project: 'acme' },
    { id: 'chat', surface: 'chat', state: 'done', updatedAt: 1, project: 'acme' },
  ])
  return createFleet(createCli(orca.runner), Date.now, { dataDir: tempDir() }).view()
}

test('a live terminal coordinator is reached at its terminal, a chat one at its session', async () => {
  const w = await world()
  expect(coordinatorAddress('coord', w)).toEqual({ address: 'term_coord', sessionId: 'coord' })
  expect(coordinatorAddress('chat', w)).toEqual({ address: 'orca_session_id:chat', sessionId: 'chat' })
})

test('no coordinator, or one whose terminal is gone, has no address and says why', async () => {
  const w = await world()
  expect(coordinatorAddress(null, w)).toEqual({ address: null, reason: 'none' })
  expect(coordinatorAddress('gone', w)).toEqual({ address: null, reason: 'not-running' })
  expect(coordinatorAddress('missing', w)).toEqual({ address: null, reason: 'not-running' })
})

test('the file changes only when the address does', () => {
  const path = join(tempDir(), 'coordinator.json')
  expect(publishCoordinatorAddress(path, { address: 'term_a', sessionId: 'a' })).toBe(true)
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 1, address: 'term_a', sessionId: 'a' })
  utimesSync(path, 1, 1)
  expect(publishCoordinatorAddress(path, { address: 'term_a', sessionId: 'a' })).toBe(false)
  expect(statSync(path).mtimeMs).toBe(1000)
  expect(publishCoordinatorAddress(path, { address: null, reason: 'not-running' })).toBe(true)
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 1, address: null, reason: 'not-running' })
})
