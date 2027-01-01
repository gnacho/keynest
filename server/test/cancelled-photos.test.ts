import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cancelBooking, removeCancelledPhotos } from '../src/cancel-booking.js'
import { addProperty, startServer, type TestServer } from './helpers/server-process.js'

let server: TestServer
let photosDir: string

beforeAll(async () => {
  server = await startServer()
  photosDir = join(server.dataDir, 'photos')
  addProperty(server.db)
}, 30_000)

afterAll(() => server.cleanup())

beforeEach(() => {
  for (const table of ['cleanings', 'reservations', 'kv']) server.db.prepare(`DELETE FROM ${table}`).run()
  server.db.prepare(`INSERT INTO reservations (id, property_id, uid, checkin, checkout, summary, created_at)
                     VALUES ('res-1', 'prop-1', 'res-1@airbnb.com', '2099-01-01', '2099-01-03', 'Reserved', 0)`).run()
})

function addCleaning(id: string, reservationId: string | null, names: string[]): void {
  server.db.prepare("INSERT INTO cleanings (id, property_id, reservation_id, date, photos, created_at) VALUES (?, 'prop-1', ?, '2099-01-03', ?, 0)")
    .run(id, reservationId, JSON.stringify(names.map((name) => `/photos/${name}`)))
}

const write = (name: string) => writeFileSync(join(photosDir, name), 'photo')
const onDisk = (name: string) => existsSync(join(photosDir, name))

describe('photos of the cleanings of a cancelled booking', () => {
  it('are removed by the server after the sync', async () => {
    write('server.jpg')
    addCleaning('cleaning-1', 'res-1', ['server.jpg'])
    cancelBooking(server.db, 'res-1')
    await vi.waitFor(() => expect(onDisk('server.jpg')).toBe(false), { timeout: 20_000, interval: 200 })
  }, 30_000)

  it('stay when the cancellation is rolled back', () => {
    write('rollback.jpg')
    addCleaning('cleaning-1', 'res-1', ['rollback.jpg'])
    expect(() => server.db.transaction(() => {
      cancelBooking(server.db, 'res-1')
      throw new Error('fictitious failure')
    })()).toThrow('fictitious failure')

    removeCancelledPhotos(server.db, photosDir)
    expect(onDisk('rollback.jpg')).toBe(true)
  })

  it('stay while another record uses them', () => {
    for (const name of ['cleaning.jpg', 'task.jpg', 'property.jpg', 'unused.jpg']) write(name)
    addCleaning('cleaning-1', 'res-1', ['cleaning.jpg', 'task.jpg', 'property.jpg', 'unused.jpg'])
    addCleaning('cleaning-2', null, ['cleaning.jpg'])
    server.db.prepare(`INSERT INTO maintenance_tasks (id, property_id, title, checks, photos, created_at)
                       VALUES ('task-1', 'prop-1', 'Fictitious task', '[]', '["/photos/task.jpg"]', 0)`).run()
    server.db.prepare("UPDATE properties SET photo = '/photos/property.jpg'").run()

    cancelBooking(server.db, 'res-1')
    removeCancelledPhotos(server.db, photosDir)
    expect(['cleaning.jpg', 'task.jpg', 'property.jpg', 'unused.jpg'].filter(onDisk)).toEqual(['cleaning.jpg', 'task.jpg', 'property.jpg'])
  })

  it('are tried again when one cannot be removed, without stopping the rest', () => {
    mkdirSync(join(photosDir, 'blocked.jpg')) // un directorio no se puede borrar como fichero
    write('after.jpg')
    addCleaning('cleaning-1', 'res-1', ['blocked.jpg', 'missing.jpg', 'after.jpg'])
    cancelBooking(server.db, 'res-1')
    removeCancelledPhotos(server.db, photosDir)
    expect(onDisk('after.jpg')).toBe(false)
    expect(onDisk('blocked.jpg')).toBe(true)

    rmSync(join(photosDir, 'blocked.jpg'), { recursive: true })
    write('blocked.jpg')
    removeCancelledPhotos(server.db, photosDir)
    expect(onDisk('blocked.jpg')).toBe(false)
  })
})
