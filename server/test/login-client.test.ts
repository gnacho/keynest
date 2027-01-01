import bcrypt from 'bcryptjs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startServer, type TestServer } from './helpers/server-process.js'

let server: TestServer

function login(username: string): Promise<Response> {
  return fetch(`${server.base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'not-the-password' }),
  })
}

beforeAll(async () => {
  server = await startServer()
}, 30_000)

afterAll(() => server.cleanup())

describe('login over a real connection', () => {
  it('records failed logins under the address of the connection', async () => {
    expect((await login('admin')).status).toBe(401)

    const rows = server.db.prepare('SELECT ip FROM login_attempts').all() as Array<{ ip: string }>
    expect(rows).toHaveLength(1)
    expect(rows[0].ip).not.toBe('unknown')
    expect(rows[0].ip).toContain('127.0.0.1')
  })

  it('does the same password work when the user does not exist', async () => {
    const compare = vi.spyOn(bcrypt, 'compare')
    await login('nobody')

    expect(compare).toHaveBeenCalledTimes(1)
    expect(compare.mock.calls[0][1]).toMatch(/^\$2[aby]\$10\$[./A-Za-z0-9]{53}$/)
    compare.mockRestore()
  })
})
