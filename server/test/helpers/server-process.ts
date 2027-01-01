import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb, type DB } from '../../src/db.js'

export interface TestServer {
  base: string
  dataDir: string
  db: DB
  login: () => Promise<string>
  cleanup: () => void
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0))
    })
  })
}

/** Arranca la app completa (index.ts) en un puerto libre y con datos nuevos.
 *  Una vez por fichero de test: index.ts registra rutas y jobs al importarse. */
export async function startServer(extraEnv: Record<string, string> = {}): Promise<TestServer> {
  const dataDir = mkdtempSync(join(tmpdir(), 'keynest-server-'))
  const port = await freePort()
  Object.assign(process.env, {
    PORT: String(port),
    DATA_DIR: dataDir,
    AIRBNB_DATA_DIR: join(dataDir, 'airbnb'),
    AUTH_USER: 'admin',
    AUTH_PASS: 'fictitious-pass',
    ENC_KEY: 'b'.repeat(64),
    SESSION_SECRET: 's'.repeat(64),
    TRUST_PROXY: 'false',
    ...extraEnv,
  })
  await import('../../src/index.js')
  const base = `http://127.0.0.1:${port}`
  for (let i = 0; ; i++) {
    const up = await fetch(`${base}/api/auth/demo-status`).then(() => true, () => false)
    if (up) break
    if (i > 100) throw new Error('server did not start')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  const db = openDb(dataDir, 'keynest.db')
  return {
    base,
    dataDir,
    db,
    cleanup: () => {
      db.close()
      rmSync(dataDir, { recursive: true, force: true })
    },
    login: async () => {
      const res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'fictitious-pass' }),
      })
      return cookieOf(res)
    },
  }
}

export function cookieOf(res: Response): string {
  return (res.headers.get('set-cookie') ?? '').split(';')[0]
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function addProperty(db: DB, id = 'prop-1'): void {
  db.prepare('INSERT INTO properties (id, slug, name, address, photo, instructions, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, id, 'Fictitious flat', 'Fictitious street', '', '', Date.now())
}
