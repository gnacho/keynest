import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { addProperty, sha256, startServer, type TestServer } from './helpers/server-process.js'

const PERSON_TOKEN = 'fictitious-person-token'
const ORDER_TOKEN = 'fictitious-work-order-token'

let server: TestServer
let cookie: string

beforeAll(async () => {
  server = await startServer()
  cookie = await server.login()
  addProperty(server.db)
  server.db.prepare("INSERT INTO people (id, name, role, hourly_rate, token_hash, created_at) VALUES ('person-1', 'Fictitious cleaner', 'limpieza', 10, ?, ?)")
    .run(sha256(PERSON_TOKEN), Date.now())
  server.db.prepare(`INSERT INTO cleanings (id, property_id, date, status, assignee_ids, created_at)
                     VALUES ('cleaning-1', 'prop-1', '2026-01-02', 'asignada', '["person-1"]', ?)`).run(Date.now())
  server.db.prepare(`INSERT INTO maintenance_tasks (id, property_id, title, checks, photos, token_hash, created_at)
                     VALUES ('task-1', 'prop-1', 'Fictitious task', '[]', '[]', ?, ?)`).run(sha256(ORDER_TOKEN), Date.now())
}, 30_000)

afterAll(() => server.cleanup())

async function send(method: string, path: string, body: Record<string, unknown>): Promise<{ status: number; json: Record<string, any> }> {
  const res = await fetch(`${server.base}${path}`, {
    method,
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: (await res.json()) as Record<string, any> }
}

const complete = (hours: number, amount = 0) =>
  send('POST', `/api/t/${PERSON_TOKEN}/cleanings/cleaning-1`, {
    action: 'complete',
    workLog: [{ personId: 'person-1', hours }],
    supplies: [{ label: 'Fictitious product', amount }],
  })

const expense = () => server.db.prepare("SELECT amount FROM expenses WHERE source_cleaning_id = 'cleaning-1'").get()

describe('cleaning and work order amounts', () => {
  it('rejects negative hours, products and costs', async () => {
    expect((await complete(-1)).status).toBe(400)
    expect((await complete(1, -5)).status).toBe(400)
    expect((await send('PUT', '/api/cleanings/cleaning-1', { workLog: [{ personId: 'person-1', hours: -1 }] })).status).toBe(400)
    expect((await send('PUT', '/api/cleanings/cleaning-1', { supplies: [{ label: 'Fictitious product', amount: -1 }] })).status).toBe(400)
    expect((await send('POST', `/api/t/${ORDER_TOKEN}/task`, { action: 'complete', cost: -1 })).status).toBe(400)
    expect((await send('PUT', '/api/maintenance/task-1', { cost: -1 })).status).toBe(400)
  })

  it('does not change a cleaning that is already confirmed', async () => {
    expect((await complete(2)).status).toBe(200)
    expect(expense()).toEqual({ amount: 20 })

    const again = await complete(8)
    expect(again.status).toBe(409)
    expect(again.json.code).toBe('archived')
    expect(expense()).toEqual({ amount: 20 })
  })
})

describe('manual reservation dates', () => {
  const create = (checkin: string, checkout: string) =>
    send('POST', '/api/reservations', { propertyId: 'prop-1', guestName: 'Fictitious guest', checkin, checkout })

  it('only accepts real dates with the checkout after the checkin', async () => {
    expect((await create('tomorrow', '2026-05-03')).status).toBe(400)
    expect((await create('2026-02-30', '2026-03-03')).status).toBe(400)
    expect((await create('2026-05-03', '2026-05-01')).status).toBe(400)
    expect((await create('2026-05-01', '2026-05-01')).status).toBe(400)
    expect((await create('2026-05-01', '2026-05-03')).status).toBe(201)
  })

  it('checks an edit against the stored dates', async () => {
    const { json } = await create('2026-06-01', '2026-06-03')
    const path = `/api/reservations/${json.reservation.id}`

    expect((await send('PUT', path, { checkin: '2026-06-05' })).status).toBe(400)
    expect((await send('PUT', path, { checkout: 'soon' })).status).toBe(400)
    expect((await send('PUT', path, { checkout: '2026-06-06' })).status).toBe(200)
    expect((await send('PUT', path, { notes: 'Fictitious note' })).status).toBe(200)
  })
})
