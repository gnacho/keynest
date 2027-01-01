import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cookieOf, startServer, type TestServer } from './helpers/server-process.js'

let server: TestServer
let admin: string
let demo: string

beforeAll(async () => {
  server = await startServer({ SSE_MAX_CLIENTS: '2' })
  admin = await server.login()
  demo = cookieOf(await fetch(`${server.base}/api/auth/demo`, { method: 'POST' }))
  const dir = join(server.dataDir, 'airbnb')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'airbnb_sesion.json'), JSON.stringify({ viva: false, detalle: 'fictitious detail' }))
}, 30_000)

afterAll(() => server.cleanup())

describe('demo sessions', () => {
  it('have their own quota of live connections', async () => {
    const control = new AbortController()
    const open = (cookie: string) => fetch(`${server.base}/api/events`, { headers: { cookie }, signal: control.signal })

    expect((await open(demo)).status).toBe(200)
    expect((await open(demo)).status).toBe(200)
    expect((await open(demo)).status).toBe(429)

    expect((await open(admin)).status).toBe(200)
    expect((await open(admin)).status).toBe(200)
    expect((await open(admin)).status).toBe(429)
    control.abort()
  })

  it('see the Airbnb integration as not configured', async () => {
    const status = async (cookie: string) =>
      (await fetch(`${server.base}/api/airbnb/status`, { headers: { cookie } })).json() as Promise<Record<string, unknown>>

    expect(await status(admin)).toMatchObject({ configurada: true, sesion: { detalle: 'fictitious detail' } })
    expect(await status(demo)).toEqual({ sesion: null, configurada: false, motivo: 'sin_estado', estadoGuardado: {} })
  })
})
