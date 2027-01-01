import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { encryptSecret } from '../src/db.js'
import { addProperty, sha256, startServer, type TestServer } from './helpers/server-process.js'

const TOKEN = 'fictitious-work-order-token'
const CHECKS = [{ id: 'c1', label: 'Fictitious step', done: false }]
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])

let server: TestServer

beforeAll(async () => {
  server = await startServer()
  addProperty(server.db)
  server.db.prepare(`INSERT INTO maintenance_tasks (id, property_id, title, checks, photos, token_hash, token_cipher, created_at)
                     VALUES (?, ?, ?, ?, '[]', ?, ?, ?)`)
    .run('task-1', 'prop-1', 'Fictitious task', JSON.stringify(CHECKS), sha256(TOKEN), encryptSecret(server.db, TOKEN), Date.now())
}, 30_000)

afterAll(() => server.cleanup())

function act(body: Record<string, unknown>): Promise<Response> {
  return fetch(`${server.base}/api/t/${TOKEN}/task`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('work order link', () => {
  it('shows the checklist of the order', async () => {
    const res = await fetch(`${server.base}/api/t/${TOKEN}`)
    const payload = (await res.json()) as { task: { checks: unknown } }
    expect(payload.task.checks).toEqual(CHECKS)
  })

  it('returns the same task fields from every action', async () => {
    const shown = (await (await fetch(`${server.base}/api/t/${TOKEN}`)).json()) as { task: Record<string, unknown> }
    const fields = Object.keys(shown.task).sort()

    const toggled = (await (await act({ action: 'toggle-check', checkId: 'c1' })).json()) as { task: Record<string, unknown> }
    expect(Object.keys(toggled.task).sort()).toEqual(fields)
    expect(toggled.task.checks).toEqual([{ ...CHECKS[0], done: true }])

    const form = new FormData()
    form.append('photo', new File([PNG], 'photo.png', { type: 'image/png' }))
    const uploaded = (await (await fetch(`${server.base}/api/t/${TOKEN}/task/photo`, { method: 'POST', body: form })).json()) as { task: Record<string, unknown> }
    expect(Object.keys(uploaded.task).sort()).toEqual(fields)
    expect(uploaded.task.photos).toHaveLength(1)
  })
})
