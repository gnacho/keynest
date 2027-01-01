import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { addProperty, sha256, startServer, type TestServer } from './helpers/server-process.js'

const TOKEN = 'fictitious-work-order-token'
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
const UPLOADS = 6

let server: TestServer
let cookie: string

beforeAll(async () => {
  server = await startServer()
  cookie = await server.login()
  addProperty(server.db)
}, 30_000)

afterAll(() => server.cleanup())

function addCleaning(id: string): void {
  server.db.prepare("INSERT INTO cleanings (id, property_id, date, created_at) VALUES (?, 'prop-1', '2099-01-02', ?)").run(id, Date.now())
}

function addTask(id: string, token: string): void {
  server.db.prepare(`INSERT INTO maintenance_tasks (id, property_id, title, checks, photos, token_hash, created_at)
                     VALUES (?, 'prop-1', 'Fictitious task', '[]', '[]', ?, ?)`).run(id, sha256(token), Date.now())
}

function upload(path: string): Promise<Response> {
  const form = new FormData()
  form.append('photo', new File([PNG], 'photo.png', { type: 'image/png' }))
  return fetch(`${server.base}${path}`, { method: 'POST', headers: { cookie }, body: form })
}

function photosOf(table: 'cleanings' | 'maintenance_tasks', id: string): string[] {
  const row = server.db.prepare(`SELECT photos FROM ${table} WHERE id = ?`).get(id) as { photos: string }
  return JSON.parse(row.photos) as string[]
}

function onDisk(photo: string): boolean {
  return existsSync(join(server.dataDir, photo))
}

describe('photo uploads', () => {
  it('keeps every photo sent at the same time', async () => {
    addCleaning('cleaning-1')
    addTask('task-1', TOKEN)

    for (const [table, id, path] of [
      ['cleanings', 'cleaning-1', '/api/cleanings/cleaning-1/photo'],
      ['maintenance_tasks', 'task-1', `/api/t/${TOKEN}/task/photo`],
    ] as const) {
      const results = await Promise.all(Array.from({ length: UPLOADS }, () => upload(path)))
      expect(results.map((res) => res.status), table).toEqual(Array(UPLOADS).fill(200))
      const photos = photosOf(table, id)
      expect(new Set(photos).size, table).toBe(UPLOADS)
      expect(photos.every(onDisk), table).toBe(true)
    }
  })

  it('removes the files when the cleaning or the task is deleted', async () => {
    addCleaning('cleaning-2')
    addTask('task-2', 'another-fictitious-token')
    await upload('/api/cleanings/cleaning-2/photo')
    await upload('/api/t/another-fictitious-token/task/photo')
    const photos = [...photosOf('cleanings', 'cleaning-2'), ...photosOf('maintenance_tasks', 'task-2')]
    expect(photos).toHaveLength(2)
    expect(photos.every(onDisk)).toBe(true)

    for (const path of ['/api/cleanings/cleaning-2', '/api/maintenance/task-2']) {
      expect((await fetch(`${server.base}${path}`, { method: 'DELETE', headers: { cookie } })).status).toBe(200)
    }
    expect(photos.filter(onDisk)).toEqual([])
  })
})
