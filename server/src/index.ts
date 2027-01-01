import { mkdirSync, readFileSync, writeFileSync, unlinkSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { hostname, arch as osArch, platform, totalmem, type, release, cpus } from 'node:os'
import crypto from 'node:crypto'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { isOwnedStoredPhoto, isSafeStoredPhotoPath, removeStoredPhoto } from './photo-path.js'
import { registerMediaRoutes, signMediaPayload } from './media.js'
import { workOrderPayload } from './work-order.js'
import { assignedSql, isAssignedTo, personProperties } from './person-scope.js'
import { migrateLegacySecrets } from './secrets-migration.js'
import { ensureExternalSecrets } from './external-secrets.js'
import { streamSSE } from 'hono/streaming'
import { bodyLimit } from 'hono/body-limit'
import { Hono } from 'hono'
import { z } from 'zod'
import * as auth from './auth.js'
import type { AppEnv } from './auth.js'
import { audit, openDb, kvGet, kvSet, encryptSecret, decryptSecret, hydrateCleaning, cleaningCostOf, syncCleaningExpense, removeCleaningExpense, ensurePrivateDir } from './db.js'
import { syncAll, syncStatus } from './sync.js'
import { fetchIcs, icsToReservations, parseIcs } from './ical.js'
import { reseedDemo, seedDemo } from './seed-demo.js'
import { saveTedeeConfig, tedeeConfig, tedeeLocks, tedeeAccesses } from './tedee.js'
import { currentId, updateStatus, updateProgress, getUpdateHistory, consumePendingUpdate, requestUpdate, requestRollback } from './update.js'
import { importAirbnb, parseAirbnbCsv } from './import-airbnb.js'
import { syncAirbnb, airbnbStatus, crearPairing, pairingVigente, consumirPairing, guardarSesion, marcarSesionRestaurada } from './airbnb-sync.js'
import { sincronizarPagos, pagadoDeReserva, parseImporteES } from './airbnb-payments.js'
import { configurePush, flushNotificationQueue, notifyUsers } from './push.js'
import { registerPushRoutes } from './routes-push.js'
import * as alerts from './alerts.js'
import { backupDirPath, getBackupConfig, setBackupConfig, runBackup, cleanOldBackups } from './backup.js'
import { createHub } from './sse.js'
import type { DB, CleaningRow, PropertyRow } from './db.js'
import type { TedeeLock, TedeeAccess } from './tedee.js'
import type { IcsReservation } from './ical.js'
import { removeCancelledPhotos, type CancelledBooking } from './cancel-booking.js'
import type { ReservaAcortadaItem } from './alerts.js'
import { registerCancellationRoutes } from './routes-cancellations.js'

type Row = Record<string, any>

const DEFAULT_CATEGORIES = [
  { key: 'cerradura/pilas', label: 'Cerradura/pilas', icon: 'lock' },
  { key: 'electricidad', label: 'Electricidad', icon: 'zap' },
  { key: 'fontanería', label: 'Fontanería', icon: 'droplets' },
  { key: 'climatización', label: 'Climatización', icon: 'thermometer' },
  { key: 'mobiliario', label: 'Mobiliario', icon: 'sofa' },
  { key: 'persianas', label: 'Persianas', icon: 'blinds' },
]

const envSchema = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65535).default(8081),
    DATA_DIR: z.string().default('./data'),
    STATIC_DIR: z.string().default('../public'),
    AUTH_USER: z.string().min(1),
    AUTH_PASS: z.string().min(6),
    SYNC_INTERVAL_MS: z.coerce.number().int().min(60000).default(15 * 60 * 1000),
    VAPID_PUBLIC_KEY: z.string().optional(),
    VAPID_PRIVATE_KEY: z.string().optional(),
    VAPID_SUBJECT: z.string().optional(),
    ENC_KEY: z.string().min(32).optional(),
    SESSION_SECRET: z.string().min(32).optional(),
    TRUST_PROXY: z.enum(['true', 'false']).default('false'),
  })
  .superRefine((env, ctx) => {
    const MARKERS = ['cambia', 'changeme', 'change-me', 'example', 'placeholder', 'your-secret', 'replace_me', 'xxx']
    for (const [key, val] of [['AUTH_PASS', env.AUTH_PASS], ['SESSION_SECRET', env.SESSION_SECRET], ['ENC_KEY', env.ENC_KEY]] as Array<[string, string | undefined]>) {
      if (val && MARKERS.some((m) => val.toLowerCase().includes(m))) {
        ctx.addIssue({ code: 'custom', path: [key], message: `${key} contiene un valor de ejemplo del .env.example; genera un secreto real` })
      }
    }
  })
const env = envSchema.parse(process.env) // fail-fast si falta algo crítico
const config = {
  port: env.PORT,
  dataDir: env.DATA_DIR,
  staticDir: resolve(env.STATIC_DIR),
  authUser: env.AUTH_USER,
  authPass: env.AUTH_PASS,
  syncIntervalMs: env.SYNC_INTERVAL_MS,
}

const prodDb = openDb(config.dataDir, 'keynest.db')
const demoDb = openDb(config.dataDir, 'keynest_demo.db')
// Instalaciones actualizadas traen directorios creados con el umask antiguo:
// se endurecen en cada arranque, no solo cuando el código los crea.
for (const dir of ['photos', 'avatars'].map((name) => join(config.dataDir, name)).concat(backupDirPath(config.dataDir))) {
  ensurePrivateDir(dir)
}
ensureExternalSecrets(config.dataDir, [prodDb, demoDb])
if (migrateLegacySecrets(prodDb)) console.log('[security] claves legacy migradas en producción')
if (migrateLegacySecrets(demoDb)) console.log('[security] claves legacy migradas en demo')
seedDemo(demoDb)
// La demo se degrada sola: sin refresco, las fechas de la siembra inicial se
// quedan en el pasado (#347). Al arrancar y una vez al día, se regenera.
reseedDemo(demoDb)
await auth.ensureBootstrapAdmin(prodDb, config)
auth.cleanExpiredSessions(prodDb)
configurePush({
  publicKey: process.env.VAPID_PUBLIC_KEY,
  privateKey: process.env.VAPID_PRIVATE_KEY,
  subject: process.env.VAPID_SUBJECT,
})

const app = new Hono<AppEnv>()

/* ---------------------------------------------------------- headers seguridad */
// GC_ORIGIN (solo demo pública, issue #224): origen extra permitido en CSP
// para el tracker GoatCounter. Las instalaciones normales no lo definen.
const gcOrigin = process.env.GC_ORIGIN ? ` ${process.env.GC_ORIGIN}` : ''
app.use('*', async (c, next) => {
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('X-Frame-Options', 'DENY')
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin')
  c.header('Permissions-Policy', 'geolocation=(), microphone=(), camera=()')
  c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  c.header('Content-Security-Policy', `default-src 'self'; script-src 'self' 'unsafe-inline'${gcOrigin}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'${gcOrigin}`)
  await next()
})

/* ------------------------------------------------------ body cap (auditoría)
   Techo defensivo de 11 MB para todo body HTTP: cubre los uploads legítimos
   (fotos ≤10 MB + overhead multipart) pero bloquea bodies gigantes en los
   endpoints JSON (login, users, sync, import) que Hono parsea sin límite. */
app.use('*', bodyLimit({ maxSize: 11 * 1024 * 1024 }))

/* ---------------------------------------------- demo de solo lectura
   La demo publicada es un escaparate: con sesión demo (is_demo) se rechaza
   TODA mutación (POST/PUT/DELETE/PATCH). Solo se permiten las rutas de
   sesión (entrar/salir/estado), para que "Salir del modo demo" funcione. */
const DEMO_READONLY_EXEMPT = ['/api/auth/login', '/api/auth/logout', '/api/auth/demo', '/api/auth/me', '/api/auth/demo-status']

app.use('/api/*', async (c, next) => {
  const method = c.req.method
  if (method !== 'POST' && method !== 'PUT' && method !== 'DELETE' && method !== 'PATCH') return next()
  if (DEMO_READONLY_EXEMPT.some((p) => c.req.path.startsWith(p))) return next()
  const user = auth.currentUser(prodDb, demoDb, c)
  if (user?.is_demo) return c.json({ error: 'la demo es de solo lectura', code: 'readonly' }, 403)
  return next()
})

/* ------------------------------------------------ SSE (contrato api-stack)
   Hub de eventos en tiempo real: las sesiones conectadas reciben
   <dominio>.changed tras cada mutación y refetchean el bootstrap. Portado de
   deltos; detalle del contrato en skill api-stack (references/sse-eventos.md). */
const hub = createHub(process.env.SSE_MAX_CLIENTS ? Number(process.env.SSE_MAX_CLIENTS) : 20)

/* Mapeo ruta → entidad de dominio (prefijo lo más específico primero).
   Tras una mutación 2xx se emite hub.broadcast(entity) para que el resto de
   sesiones refresquen. No cubre auth/avatar/update/backup/audit/sync: no
   cambian el bootstrap de dominio. */
const SSE_ENTITY_ROUTES = [
  { match: '/import/airbnb', entity: 'reservations' },
  { match: '/config/settings', entity: 'settings' },
  { match: '/config/categories', entity: 'settings' },
  { match: '/config/tedee', entity: 'settings' },
  { match: '/config/demo', entity: 'settings' },
  { match: '/maintenance', entity: 'maintenance' },
  { match: '/task', entity: 'maintenance' },
  { match: '/cleanings', entity: 'cleanings' },
  { match: '/expenses', entity: 'expenses' },
  { match: '/reservations', entity: 'reservations' },
  { match: '/properties', entity: 'properties' },
  { match: '/people', entity: 'people' },
  { match: '/users', entity: 'users' },
]

/* Middleware: tras una mutación exitosa, broadcast del dominio tocado.
   Antes de next() para que los handlers (y guarded) corran dentro. */
app.use('/api/*', async (c, next) => {
  await next()
  const method = c.req.method
  if (method !== 'POST' && method !== 'PUT' && method !== 'DELETE' && method !== 'PATCH') return
  if (c.res.status >= 400) return
  const path = c.req.path
  for (const r of SSE_ENTITY_ROUTES) {
    if (path.includes(r.match)) {
      hub.broadcast(r.entity)
      return
    }
  }
})

/* ------------------------------------------------------------------ auth API */
const loginSchema = z.object({ username: z.string().min(1), password: z.string().min(1), remember: z.boolean().optional() })

app.post('/api/auth/login', async (c) => {
  if (auth.loginRateLimited(prodDb, c)) return c.json({ error: 'demasiados intentos, espera 5 minutos' }, 429)
  const body = await c.req.json().catch(() => null)
  const parsed = loginSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const result = await auth.handleLogin(prodDb, c, parsed.data)
  if (!result) {
    auth.registerLoginFail(prodDb, c)
    return c.json({ error: 'credenciales incorrectas' }, 401)
  }
  auth.loginOk(prodDb, c)
  return c.json({ ok: true, user: result.user, restoreToken: result.restoreToken })
})

/* Login demo (un clic, sin contraseña) + estado público del modo demo */
app.get('/api/auth/demo-status', (c) => c.json({ enabled: auth.demoEnabled(prodDb) }))

app.post('/api/auth/demo', (c) => {
  const user = auth.handleDemoLogin(prodDb, c)
  if (!user) return c.json({ error: 'modo demo desactivado' }, 403)
  return c.json({ ok: true, user })
})

app.post('/api/auth/logout', async (c) => {
  auth.handleLogout(prodDb, c)
  // Invalida también el token de re-autenticación si el cliente lo envía (#290)
  const body = await c.req.json<{ token?: unknown }>().catch(() => null)
  if (typeof body?.token === 'string') auth.destroyRestoreToken(prodDb, body.token)
  return c.json({ ok: true })
})

/* Re-autenticación persistente (#290): re-crea la sesión cookie a partir del
 * token de larga duración guardado en el cliente y lo rota. */
app.post('/api/auth/restore', async (c) => {
  if (auth.loginRateLimited(prodDb, c)) return c.json({ error: 'demasiados intentos, espera 5 minutos' }, 429)
  const body = await c.req.json<{ token?: unknown }>().catch(() => null)
  const token = typeof body?.token === 'string' ? body.token : ''
  const restored = auth.restoreFromToken(prodDb, c, token)
  if (!restored) {
    auth.registerLoginFail(prodDb, c)
    return c.json({ error: 'token inválido' }, 401)
  }
  return c.json({ ok: true, user: restored.user, restoreToken: restored.newToken })
})

app.get('/api/auth/me', (c) => {
  const user = auth.currentUser(prodDb, demoDb, c)
  if (!user) return c.json({ authenticated: false }, 401)
  return c.json({ authenticated: true, user })
})

const profileSchema = z.object({
  language: z.enum(['auto', 'es', 'en']).optional(),
  lookaheadDays: z.coerce.number().int().min(1).max(30).optional(),
  displayName: z.string().max(50).optional(),
  email: z.string().email().max(100).or(z.literal('')).optional(),
})
app.put('/api/auth/profile', auth.requireAuth(prodDb, demoDb), async (c) => {
  const body = await c.req.json().catch(() => null)
  const parsed = profileSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const db = c.get('db')
  let user = c.get('user')
  if (parsed.data.language) user = auth.updateLanguage(db, user.id, parsed.data.language)
  if (parsed.data.lookaheadDays) user = auth.updateLookaheadDays(db, user.id, parsed.data.lookaheadDays)
  if (parsed.data.displayName !== undefined) {
    db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(parsed.data.displayName, user.id)
    user = { ...user, display_name: parsed.data.displayName }
  }
  if (parsed.data.email !== undefined) {
    db.prepare('UPDATE users SET email = ? WHERE id = ?').run(parsed.data.email, user.id)
    user = { ...user, email: parsed.data.email }
  }
  return c.json({ ok: true, user })
})

/* Cambio de contraseña (formulario app: actual + nueva ≥10) */
const passwordSchema = z.object({ current: z.string().min(1), next: z.string().min(10) })
app.put('/api/auth/password', auth.requireAuth(prodDb, demoDb), async (c) => {
  const body = await c.req.json().catch(() => null)
  const parsed = passwordSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido', code: 'format' }, 400)
  const current = auth.sessionFromCookie(c.get('db'), c)
  const res = await auth.changePassword(c.get('db'), c.get('user').id, parsed.data.current, parsed.data.next, current?.id || '')
  if (res === 'wrong-current') return c.json({ error: 'contraseña actual incorrecta', code: 'wrong-current' }, 403)
  return c.json({ ok: true })
})

/* Alta de usuario gestión (solo admin, password inicial ≥10, rol user|admin) */
const newUserSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(10),
  phone: z.string().optional(),
  role: z.enum(['user', 'admin']).optional(),
})
app.post('/api/users', auth.requireAdmin(prodDb, demoDb), async (c) => {
  const body = await c.req.json().catch(() => null)
  const parsed = newUserSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido', code: 'format' }, 400)
  const user = await auth.createUser(prodDb, parsed.data)
  if (!user) return c.json({ error: 'el usuario ya existe', code: 'exists' }, 409)
  aud(c, 'create', 'user', user.id, user.username)
  return c.json({ ok: true, user }, 201)
})

/* Actualización de la app (solo admin): estado, aplicar y rollback */
app.get('/api/update/status', auth.requireAdmin(prodDb, demoDb), async (c) => {
  return c.json(await updateStatus(prodDb, config.dataDir))
})

// Progreso del apply en curso (#232): lee update-progress.json del data dir
// (lo escribe keynest-update.sh en cada STEP). null si no hay nada fresco.
app.get('/api/update/progress', auth.requireAdmin(prodDb, demoDb), (c) => {
  return c.json({ progress: updateProgress(config.dataDir) })
})

app.get('/api/updates/history', auth.requireAdmin(prodDb, demoDb), (c) => {
  return c.json({ entries: getUpdateHistory(c.get('db')) })
})

app.post('/api/update/apply', auth.requireAdmin(prodDb, demoDb), async (c) => {
  audit(c.get('db'), c.get('user').id, 'update.apply', 'system', 'server', '')
  // El servicio va sandboxeado (User=keynest + ProtectSystem=full + no-root):
  // no puede ejecutar keynest-update.sh con privilegios. Escribe un flag en el
  // dir de datos (escribible); un systemd .path (keynest-update.path) lo
  // detecta y lanza keynest-update.service (root) on-demand. El apply es
  // async: el front sondea /api/version hasta que el build cambia.
  const ok = requestUpdate(c.get('db'), c.get('user').id, config.dataDir)
  if (!ok) return c.json({ error: 'no se pudo solicitar la actualización', code: 'UPDATE_REQUEST_FAILED' }, 500)
  return c.json({ requested: true, restarting: true }, 202)
})

/* Rollback (#154): misma mecánica que el apply - escribe el flag
   .rollback-requested; el .path lanza keynest-update.service que restaura el
   último backup (public.bak-X / server.bak-X) y reinicia. Async: el front
   sondea /api/version hasta que el build cambia (o aparece el marker anterior). */
app.post('/api/updates/rollback', auth.requireAdmin(prodDb, demoDb), async (c) => {
  audit(c.get('db'), c.get('user').id, 'update.rollback', 'system', 'server', '')
  const ok = requestRollback(c.get('db'), c.get('user').id, config.dataDir)
  if (!ok) return c.json({ error: 'no se pudo solicitar el rollback', code: 'ROLLBACK_REQUEST_FAILED' }, 500)
  return c.json({ requested: true, restarting: true }, 202)
})

/* Audit log (solo admin, últimas 100 entradas) */
app.get('/api/audit', auth.requireAdmin(prodDb, demoDb), (c) => {
  const rows = c.get('db').prepare('SELECT * FROM audit_log ORDER BY at DESC LIMIT 100').all()
  return c.json({ entries: rows })
})

/* Lista de usuarios (solo admin) */
app.get('/api/users', auth.requireAdmin(prodDb, demoDb), (c) => {
  const users = prodDb.prepare('SELECT id, username, email, phone, language, role, lookahead_days, display_name, avatar, created_at FROM users ORDER BY created_at').all()
  return c.json({ users })
})

/* Reset de contraseña por admin: destruye las sesiones del usuario */
const resetPwdSchema = z.object({ password: z.string().min(10) })
app.put('/api/users/:id/password', auth.requireAdmin(prodDb, demoDb), async (c) => {
  const body = await c.req.json().catch(() => null)
  const parsed = resetPwdSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido', code: 'format' }, 400)
  const ok = await auth.setUserPassword(prodDb, c.req.param('id')!, parsed.data.password)
  if (!ok) return c.json({ error: 'usuario no encontrado' }, 404)
  aud(c, 'update', 'user', c.req.param('id')!, 'password reset')
  return c.json({ ok: true })
})

/* Cambio de rol (admin): prohibido sobre uno mismo, protege el último admin */
const roleSchema = z.object({ role: z.enum(['user', 'admin']) })
app.put('/api/users/:id/role', auth.requireAdmin(prodDb, demoDb), async (c) => {
  const targetId = c.req.param('id')!
  if (targetId === c.get('user').id) return c.json({ error: 'no puedes cambiar tu propio rol', code: 'self' }, 403)
  const body = await c.req.json().catch(() => null)
  const parsed = roleSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido', code: 'format' }, 400)
  const target = prodDb.prepare('SELECT id, role FROM users WHERE id = ?').get(targetId) as { id: string; role: string } | undefined
  if (!target) return c.json({ error: 'usuario no encontrado' }, 404)
  if (target.role === 'admin' && parsed.data.role === 'user' && auth.countAdmins(prodDb) <= 1) {
    return c.json({ error: 'debe quedar al menos un administrador', code: 'last-admin' }, 409)
  }
  const user = auth.setUserRole(prodDb, targetId, parsed.data.role)
  aud(c, 'update', 'user', targetId, `role=${parsed.data.role}`)
  return c.json({ ok: true, user })
})

/* Cambio de idioma (admin sobre cualquier usuario) */
const userLangSchema = z.object({ language: z.enum(['auto', 'es', 'en']) })
app.put('/api/users/:id/language', auth.requireAdmin(prodDb, demoDb), async (c) => {
  const body = await c.req.json().catch(() => null)
  const parsed = userLangSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido', code: 'format' }, 400)
  const user = auth.updateLanguage(prodDb, c.req.param('id')!, parsed.data.language)
  if (!user) return c.json({ error: 'usuario no encontrado' }, 404)
  return c.json({ ok: true, user })
})

/* Borrado de usuario (admin): prohibido sobre uno mismo, protege el último admin, borra sus sesiones */
app.delete('/api/users/:id', auth.requireAdmin(prodDb, demoDb), (c) => {
  const targetId = c.req.param('id')!
  if (targetId === c.get('user').id) return c.json({ error: 'no puedes eliminarte a ti mismo', code: 'self' }, 403)
  const target = prodDb.prepare('SELECT id, username, role FROM users WHERE id = ?').get(targetId) as { id: string; username: string; role: string } | undefined
  if (!target) return c.json({ error: 'usuario no encontrado' }, 404)
  if (target.role === 'admin' && auth.countAdmins(prodDb) <= 1) {
    return c.json({ error: 'debe quedar al menos un administrador', code: 'last-admin' }, 409)
  }
  auth.deleteUser(prodDb, targetId)
  aud(c, 'delete', 'user', targetId, target.username)
  return c.json({ ok: true })
})

/* Importar CSV "Historial de transacciones" de Airbnb (solo admin).
 * dry=true (defecto) = vista previa; dry=false = aplica (idempotente).
 * map: { nombreListing: propertyId } - vive en la petición, no en el repo. */
const importSchema = z.object({
  csv: z.string().min(1).max(5 * 1024 * 1024),
  dry: z.boolean().default(true),
  map: z.record(z.string(), z.string()).default({}),
})
app.post('/api/import/airbnb', auth.requireAdmin(prodDb, demoDb), async (c) => {
  const body = await c.req.json().catch(() => null)
  const parsed = importSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido', code: 'format' }, 400)
  const { reservations, dupes, skipped, error } = parseAirbnbCsv(parsed.data.csv)
  if (error) return c.json({ error, code: 'csv' }, 400)
  const result = importAirbnb(prodDb, reservations, parsed.data.map, parsed.data.dry)
  if (!parsed.data.dry) aud(c, 'import', 'reservation', '', `airbnb csv: ${result.updated} act, ${result.inserted} nuevas`)
  return c.json({ ...result, dupes, skipped, total: reservations.length, dry: parsed.data.dry })
})

/* Estado de la sesión del scraper Airbnb (ribbon UI) */
app.get('/api/airbnb/status', auth.requireAuth(prodDb, demoDb), (c) => c.json(airbnbStatus(prodDb)))

/* Pairing: genera un código de un solo uso para subir una sesión nueva desde
   el capturador local (solo admin). En la demo lo corta el guard readonly. */
app.post('/api/airbnb/pairing', auth.requireAdmin(prodDb, demoDb), (c) => c.json(crearPairing(prodDb)))

/* Subida de sesión desde el capturador local (sin sesión de la webapp):
   la credencial es el propio código de emparejamiento, de un solo uso y con
   caducidad. Valida, escribe la sesión del scraper y retorna ok. */
const airbnbSessionSchema = z.object({
  code: z.string().min(1).max(64),
  session: z.object({
    cookies: z.array(z.any()).min(1),
    origins: z.array(z.any()),
  }),
})
app.post('/api/airbnb/session', async (c) => {
  // Ruta pública: la credencial es un código de 6 caracteres, así que se
  // limita por IP antes de comprobarlo para que no se pueda ir probando.
  if (auth.rateLimitAction(prodDb, 'airbnb:pairing', c, 10)) {
    return c.json({ error: 'demasiados intentos, espera 1 minuto', code: 'rate' }, 429)
  }
  const body = await c.req.json().catch(() => null)
  const parsed = airbnbSessionSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido', code: 'format' }, 400)
  const vigente = pairingVigente(prodDb)
  if (!vigente || vigente.code !== parsed.data.code) {
    return c.json({ error: 'código inválido o caducado', code: 'pairing' }, 401)
  }
  let ruta
  try {
    ruta = guardarSesion(parsed.data.session)
  } catch (e) {
    console.error('[airbnb] no se pudo guardar la sesión subida:', (e as Error).message)
    return c.json({ error: 'no se pudo escribir la sesión en disco', code: 'write' }, 500)
  }
  consumirPairing(prodDb, parsed.data.code)
  const flancoOk = marcarSesionRestaurada(prodDb)
  console.log(`[airbnb] sesión subida desde el capturador (${parsed.data.session.cookies.length} cookies)${flancoOk ? ', estado restaurado' : ''}`)
  return c.json({ ok: true, ruta })
})

/* Config Tedee (solo admin): bridge local + token */
app.get('/api/config/tedee', auth.requireAdmin(prodDb, demoDb), (c) => {
  const { url, token } = tedeeConfig(prodDb)
  return c.json({ url, hasToken: Boolean(token) })
})

const tedeeSchema = z.object({ url: z.string().url().or(z.literal('')), token: z.string().optional() })
app.put('/api/config/tedee', auth.requireAdmin(prodDb, demoDb), async (c) => {
  const body = await c.req.json().catch(() => null)
  const parsed = tedeeSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  saveTedeeConfig(prodDb, parsed.data.url, parsed.data.token || '')
  return c.json({ ok: true })
})

/* Test de conexión con el bridge + lista de cerraduras.
   Usa la BD de la sesión: antes leía siempre prodDb, así que una sesión de demo
   devolvía el identificador de las cerraduras reales. En demo no hay bridge
   propio, así que se responde sin salir a la red. */
app.get('/api/tedee/test', auth.requireAuth(prodDb, demoDb), async (c) => {
  if (c.get('user').is_demo) return c.json({ ok: false, code: 'demo' })
  try {
    const locks = await tedeeLocks(c.get('db'))
    return c.json({ ok: true, locks })
  } catch (err) {
    const code = (err as Error).message === 'not-configured' ? 'not-configured' : (err as Error).message.startsWith('http-') ? (err as Error).message : 'fetch'
    return c.json({ ok: false, code })
  }
})

/* Toggle modo demo (solo admin de producción) */
const demoSchema = z.object({ enabled: z.boolean() })
app.put('/api/config/demo', auth.requireAdmin(prodDb, demoDb), async (c) => {
  const body = await c.req.json().catch(() => null)
  const parsed = demoSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  kvSet(prodDb, 'demo_enabled', parsed.data.enabled ? '1' : '0')
  return c.json({ ok: true, enabled: parsed.data.enabled })
})

/* ------------------------------------------------------------------ data API */
const guarded = new Hono<AppEnv>()
guarded.use('*', auth.requireAuth(prodDb, demoDb))
registerPushRoutes(guarded)

/* SSE (contrato api-stack): eventos nombrados <dominio>.changed con id
   monótono, resync vía Last-Event-ID y heartbeat ': ping' cada 20 s (crítico
   tras Nginx Proxy Manager). Auth por cookie de sesión (EventSource same-origin). */
guarded.get('/events', (c) => {
  if (hub.size() >= hub.maxClients) return c.json({ error: 'demasiados clientes SSE' }, 429)
  c.header('X-Accel-Buffering', 'no') // imprescindible detrás de nginx
  c.header('Cache-Control', 'no-cache')
  return streamSSE(c, async (stream) => {
    hub.add(stream)
    await hub.hello(stream)
    // Resync: si el navegador reconecta con Last-Event-ID y perdió eventos,
    // UN 'sync.resync' le dice que refetchee todo vía REST.
    await hub.resync(stream, c.req.header('last-event-id') ?? '')
    const heartbeat = setInterval(() => {
      stream.write(': ping\n\n').catch(() => {})
    }, 20000)
    await new Promise<void>((resolve) => {
      stream.onAbort(() => {
        clearInterval(heartbeat)
        hub.remove(stream)
        resolve()
      })
    })
  })
})

/* Cancelaciones recientes para el aviso en pantalla (#340). Se leen de
   audit_log porque la reserva ya no existe; se registra con las rutas de push
   en el router autenticado. */
registerCancellationRoutes(guarded)

/* Accesos Tedee con caché en caliente (10 min): la ventana de 90 días puede
   paginar hasta 8 páginas por cerradura; sin caché cada bootstrap del front
   repetiría todo el barrido contra la API de Tedee. */
const accesosCache = { at: 0, datos: [] as import('./tedee.js').TedeeAccess[] }
async function accesosConCache(db: import('./db.js').DB) {
  if (Date.now() - accesosCache.at < 10 * 60 * 1000 && accesosCache.datos.length) return accesosCache.datos
  const datos = await tedeeAccesses(db)
  accesosCache.at = Date.now()
  accesosCache.datos = datos
  return datos
}

guarded.get('/bootstrap', async (c) => {
  const db = c.get('db')
  const properties = (db.prepare('SELECT * FROM properties ORDER BY created_at').all() as Row[])
    .map((p) => ({ ...p, checklist: JSON.parse(p.checklist || '[]') }))
  const reservations = (db.prepare('SELECT * FROM reservations ORDER BY checkin').all() as Row[])
    .map((r) => {
      const { total, plazos } = pagadoDeReserva(db, String(r.confirmation_code || ''))
      return plazos > 0 ? { ...r, pagado: total, numPagos: plazos } : r
    })
  const cleanings = (db.prepare('SELECT * FROM cleanings ORDER BY date').all() as Row[])
    .map((cl) => hydrateCleaning(cl as CleaningRow, properties as PropertyRow[]))
  const maintenance = (db.prepare('SELECT * FROM maintenance_tasks ORDER BY created_at DESC').all() as Row[])
    .map((t) => ({ ...t, has_token: Boolean(t.token_hash), token_hash: undefined }))
  const people = (db.prepare('SELECT id, name, phone, role, specialty, hourly_rate, token_hash, created_at FROM people ORDER BY created_at').all() as Row[])
    .map((p) => ({ ...p, has_token: Boolean(p.token_hash), token_hash: undefined }))
  const expenses = db.prepare('SELECT * FROM expenses ORDER BY year DESC, month DESC, created_at DESC').all()
  let categories = kvGet(db, 'maint_categories')
  if (!categories) categories = JSON.stringify(DEFAULT_CATEGORIES)
  const settings = {
    checkInTime: kvGet(db, 'set_checkin') || '15:00',
    checkOutTime: kvGet(db, 'set_checkout') || '11:00',
    batteryThreshold: Number(kvGet(db, 'set_battery') || 30),
    autoCleaning: kvGet(db, 'set_autoclean') !== '0',
    // Días de aviso del panel: preferencia POR USUARIO (0 = defecto global)
    lookaheadDays: c.get('user').lookahead_days || Number(kvGet(db, 'set_lookahead') || 7),
    // IDs de notificaciones de campana descartadas por este usuario (#140)
    dismissedNotifs: (() => {
      try { return JSON.parse(c.get('user').dismissed_notifs || '[]') } catch { return [] }
    })(),
  }
  const users = db.prepare('SELECT id, username AS name, phone, role FROM users').all()
  return c.json({ properties, reservations, cleanings, maintenance, people, expenses, categories: JSON.parse(categories), config: { ...settings }, sync: syncStatus(db), users, demo: c.get('user').is_demo, demoEnabled: auth.demoEnabled(prodDb) })
})

guarded.get('/tedee/bootstrap', async (c) => {
  const db = c.get('db')
  let locks: TedeeLock[] = []
  let accesses: TedeeAccess[] = []
  try {
    const [lk, ac] = await Promise.all([tedeeLocks(db, { soloAsignadas: true }), accesosConCache(db)])
    locks = lk
    accesses = ac
  } catch { /* tedee no configurado o caído */ }
  return c.json({ locks, accesses })
})

const propertySchema = z.object({
  name: z.string().min(1),
  address: z.string().default(''),
  bedrooms: z.coerce.number().int().min(0).default(1),
  bathrooms: z.coerce.number().int().min(0).default(1),
  area: z.coerce.number().int().min(0).default(0),
  photo: z.string().default('/prop-carmen.svg').refine((value) => !value.startsWith('/photos/') || isSafeStoredPhotoPath(value), { message: 'foto inválida' }),
  icalUrl: z.string().default(''),
  checklist: z.array(z.string()).default([]),
  instructions: z.string().default(''),
  owner_id: z.string().nullable().default(null),
  ownerId: z.string().nullable().optional(), // frontend envía camelCase
}).transform((d) => ({ ...d, owner_id: d.ownerId ?? d.owner_id }))

function slugify(name: string): string {
  return name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'inmueble'
}

const aud = (c: import('hono').Context<AppEnv>, action: string, entity: string, entityId: string, detail = '') => audit(c.get('db'), c.get('user')?.id, action, entity, entityId, detail)

guarded.post('/properties', async (c) => {
  const body = await c.req.json().catch(() => null)
  const parsed = propertySchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const d = parsed.data
  if (d.photo.startsWith('/photos/') && !isOwnedStoredPhoto([], d.photo)) return c.json({ error: 'foto no asignable' }, 400)
  let slug = slugify(d.name)
  let n = 2
  const db = c.get('db')
  while (db.prepare('SELECT id FROM properties WHERE slug = ?').get(slug)) slug = `${slugify(d.name)}-${n++}`
  const id = crypto.randomUUID()
  c.get('db').prepare(`INSERT INTO properties (id, slug, name, address, bedrooms, bathrooms, area, photo, ical_url, checklist, instructions, owner_id, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, slug, d.name, d.address, d.bedrooms, d.bathrooms, d.area, d.photo, d.icalUrl, JSON.stringify(d.checklist), d.instructions, d.owner_id, Date.now())
  const property = db.prepare('SELECT * FROM properties WHERE id = ?').get(id) as Row
  aud(c, 'create', 'property', id, d.name)
  return c.json({ ok: true, property: { ...property, checklist: JSON.parse(property.checklist) } }, 201)
})

guarded.put('/properties/:id', async (c) => {
  const db = c.get('db')
  const existing = db.prepare('SELECT * FROM properties WHERE id = ?').get(c.req.param('id')) as Row | undefined
  if (!existing) return c.json({ error: 'no encontrado' }, 404)
  const body = await c.req.json().catch(() => null)
  const parsed = propertySchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const d = parsed.data
  const currentPhotos = typeof existing.photo === 'string' ? [existing.photo] : []
  if (d.photo.startsWith('/photos/') && !isOwnedStoredPhoto(currentPhotos, d.photo)) return c.json({ error: 'foto no asignable' }, 400)
  db.prepare(`UPDATE properties SET name=?, address=?, bedrooms=?, bathrooms=?, area=?, photo=?, ical_url=?, checklist=?, instructions=?, owner_id=? WHERE id=?`)
    .run(d.name, d.address, d.bedrooms, d.bathrooms, d.area, d.photo, d.icalUrl, JSON.stringify(d.checklist), d.instructions, d.owner_id, existing.id)
  const property = db.prepare('SELECT * FROM properties WHERE id = ?').get(existing.id) as Row
  aud(c, 'update', 'property', existing.id, d.name)
  return c.json({ ok: true, property: { ...property, checklist: JSON.parse(property.checklist) } })
})

/* Crear una reserva manual (guest + fechas). El uid se genera local para no
   colisionar con los del sync iCal/CSV. */
guarded.post('/reservations', async (c) => {
  const body = await c.req.json().catch(() => null)
  const parsed = z
    .object({
      propertyId: z.string().min(1),
      guestName: z.string().min(1),
      checkin: z.string(),
      checkout: z.string(),
      guests: z.number().int().min(1).max(16).optional(),
      amount: z.number().min(0).optional(),
    })
    .safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const d = parsed.data
  const db = c.get('db')
  if (!db.prepare('SELECT id FROM properties WHERE id = ?').get(d.propertyId)) {
    return c.json({ error: 'inmueble no encontrado' }, 404)
  }
  const id = crypto.randomUUID()
  const hoy = new Date().toISOString().slice(0, 10)
  db.prepare(
    `INSERT INTO reservations (id, property_id, uid, checkin, checkout, summary, confirmation_code, phone_last4, amount, guest_name, booked_date, guests, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, d.propertyId, `manual-${id}`, d.checkin, d.checkout, 'Manual', '', '',
    d.amount ?? 0, d.guestName, hoy, d.guests ?? null, Date.now(),
  )
  const reservation = db.prepare('SELECT * FROM reservations WHERE id = ?').get(id)
  aud(c, 'create', 'reservation', id, d.guestName)
  return c.json({ ok: true, reservation }, 201)
})

/* Validador de URL iCal: descarga y comprueba que sea un calendario usable.
   Devuelve códigos de error para que el frontend los traduzca. */
const icalSchema = z.object({ url: z.string().url() })
guarded.post('/ical/validate', async (c) => {
  const body = await c.req.json().catch(() => null)
  const parsed = icalSchema.safeParse(body)
  if (!parsed.success) return c.json({ ok: false, code: 'url' })
  try {
    const text = await fetchIcs(parsed.data.url)
    if (!text.includes('BEGIN:VCALENDAR')) return c.json({ ok: false, code: 'not-ics' })
    const events = parseIcs(text)
    const reservations = icsToReservations(events)
    if (events.length === 0) return c.json({ ok: false, code: 'empty' })
    return c.json({ ok: true, count: reservations.length })
  } catch (error) {
    const http = /^HTTP (\d+)$/.exec((error as Error).message)
    if (http) return c.json({ ok: false, code: 'http', status: Number(http[1]) })
    return c.json({ ok: false, code: 'fetch' })
  }
})

/* Crear limpieza. Sin límite de antelación (el margen solo rige los avisos del
   panel). Fecha ocupada = aviso NO bloqueante: 409 'occupied' salvo force=true. */
const cleaningSchema = z.object({
  propertyId: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reservationId: z.string().optional(),
  force: z.boolean().optional(),
})
guarded.post('/cleanings', async (c) => {
  const db = c.get('db')
  const body = await c.req.json().catch(() => null)
  const parsed = cleaningSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const d = parsed.data
  const property = db.prepare('SELECT * FROM properties WHERE id = ?').get(d.propertyId) as Row | undefined
  if (!property) return c.json({ error: 'inmueble no encontrado' }, 404)

  if (d.reservationId) {
    const dup = db.prepare('SELECT * FROM cleanings WHERE reservation_id = ?').get(d.reservationId)
    if (dup) return c.json({ ok: true, cleaning: dup, existing: true })
  }
  // Sin límite de antelación: el margen de días solo aplica a avisos del panel.
  // Fecha ocupada = aviso NO bloqueante: 409 'occupied' salvo que venga force=true
  // (la UI muestra el doble aviso y reintenta con force).
  // Ocupación estricta: entrada y salida SÍ están permitidas (por eso < y > estrictos)
  const occupied = db.prepare(
    "SELECT uid FROM reservations WHERE property_id = ? AND checkin < ? AND checkout > ? LIMIT 1",
  ).get(d.propertyId, d.date, d.date)
  if (occupied && !d.force) return c.json({ error: 'fecha ocupada', code: 'occupied' }, 409)

  const checklist = JSON.parse(property.checklist || '[]') as string[]
  const checks = checklist.map((label, i) => ({ id: `chk-${i}`, label, done: false }))
  // Snapshot de instrucciones heredado del inmueble; a partir de aquí la limpieza
  // es dueña de su copia (editable sin tocar el maestro).
  const instructions = property.instructions ?? ''
  const id = crypto.randomUUID()
  db.prepare(`INSERT INTO cleanings (id, property_id, reservation_id, date, status, assignee_ids, estimated_hours, checks, instructions, photos, created_at)
              VALUES (?, ?, ?, ?, 'pendiente', '[]', 2, ?, ?, '[]', ?)`)
    .run(id, d.propertyId, d.reservationId ?? null, d.date, JSON.stringify(checks), instructions, Date.now())
  const cleaning = db.prepare('SELECT * FROM cleanings WHERE id = ?').get(id)
  aud(c, 'create', 'cleaning', id, `${d.propertyId} ${d.date}`)
  return c.json({ ok: true, cleaning }, 201)
})

/* Importe manual + notas de una reserva (iCal no trae importes).
   Las reservas MANUALES (uid `manual-*`) permiten editar además datos completos:
   huésped, fechas, nº huéspedes e importe (#165). Las del iCal/CSV solo
   aceptan amount/notes (la fuente es Airbnb). */
const resUpdateSchema = z.object({
  amount: z.coerce.number().min(0).optional(),
  notes: z.string().optional(),
  guestName: z.string().min(1).optional(),
  checkin: z.string().optional(),
  checkout: z.string().optional(),
  guests: z.coerce.number().int().min(1).max(16).optional(),
})
function isManualReservation(row: Row): boolean {
  return typeof row.uid === 'string' && row.uid.startsWith('manual-')
}
guarded.put('/reservations/:id', async (c) => {
  const db = c.get('db')
  const existing = db.prepare('SELECT * FROM reservations WHERE id = ?').get(c.req.param('id')) as Row | undefined
  if (!existing) return c.json({ error: 'no encontrada' }, 404)
  const body = await c.req.json().catch(() => null)
  const parsed = resUpdateSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const d = parsed.data
  const manual = isManualReservation(existing)
  const fullEdit = d.guestName !== undefined || d.checkin !== undefined || d.checkout !== undefined || d.guests !== undefined
  if (fullEdit && !manual) return c.json({ error: 'solo reservas manuales', code: 'not-manual' }, 409)
  db.prepare(`UPDATE reservations SET
      amount = COALESCE(?, amount),
      notes = COALESCE(?, notes),
      guest_name = COALESCE(?, guest_name),
      checkin = COALESCE(?, checkin),
      checkout = COALESCE(?, checkout),
      guests = COALESCE(?, guests)
    WHERE id = ?`)
    .run(d.amount ?? null, d.notes ?? null, d.guestName ?? null, d.checkin ?? null, d.checkout ?? null, d.guests ?? null, existing.id)
  return c.json({ ok: true, reservation: db.prepare('SELECT * FROM reservations WHERE id = ?').get(existing.id) })
})

/* Eliminar una reserva MANUAL (las del iCal/CSV son fuente Airbnb, no se tocan).
   No borra limpiezas asociadas: se dejan sin tocar como en la creación. (#165) */
guarded.delete('/reservations/:id', async (c) => {
  const db = c.get('db')
  const existing = db.prepare('SELECT * FROM reservations WHERE id = ?').get(c.req.param('id')) as Row | undefined
  if (!existing) return c.json({ error: 'no encontrada' }, 404)
  if (!isManualReservation(existing)) return c.json({ error: 'solo reservas manuales', code: 'not-manual' }, 409)
  db.prepare('DELETE FROM reservations WHERE id = ?').run(existing.id)
  aud(c, 'delete', 'reservation', existing.id, existing.guest_name ?? '')
  return c.json({ ok: true })
})

/** Borra del disco las fotos de una limpieza o tarea que se elimina. */
function removePhotoFiles(photos: string | null | undefined): void {
  for (const photo of JSON.parse(photos || '[]') as string[]) removeStoredPhoto(join(config.dataDir, 'photos'), photo)
}

/* --------------------------------------------------- Tareas de mantenimiento */
const checkSchema = z.object({ id: z.string(), label: z.string(), done: z.boolean() })
const maintSchema = z.object({
  propertyId: z.string().min(1),
  title: z.string().min(1),
  category: z.string().default(''),
  expenseTag: z.string().default(''),
  urgent: z.boolean().default(false),
  notes: z.string().default(''),
  checks: z.array(checkSchema).optional(),
  scheduledDate: z.string().nullable().optional(),
  assignedUserId: z.string().nullable().optional(),
})
guarded.post('/maintenance', async (c) => {
  const db = c.get('db')
  const body = await c.req.json().catch(() => null)
  const parsed = maintSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const d = parsed.data
  if (!db.prepare('SELECT id FROM properties WHERE id = ?').get(d.propertyId)) return c.json({ error: 'inmueble no encontrado' }, 404)
  const id = crypto.randomUUID()
  db.prepare(`INSERT INTO maintenance_tasks (id, property_id, title, category, expense_tag, urgent, notes, status, checks, scheduled_date, assigned_user_id, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, d.propertyId, d.title, d.category, d.expenseTag, d.urgent ? 1 : 0, d.notes, d.assignedUserId ? 'asignada' : 'nueva', JSON.stringify(d.checks ?? []), d.scheduledDate ?? null, d.assignedUserId ?? null, Date.now())
  aud(c, 'create', 'maintenance', id, d.title)
  return c.json({ ok: true, task: db.prepare('SELECT * FROM maintenance_tasks WHERE id = ?').get(id) }, 201)
})

const maintUpdateSchema = z.object({
  status: z.enum(['nueva', 'asignada', 'finalizada']).optional(),
  assigneeId: z.string().nullable().optional(),
  assignedUserId: z.string().nullable().optional(),
  cost: z.number().nullable().optional(),
  title: z.string().min(1).optional(),
  category: z.string().optional(),
  expenseTag: z.string().optional(),
  urgent: z.boolean().optional(),
  notes: z.string().optional(),
  scheduledDate: z.string().nullable().optional(),
  checks: z.array(checkSchema).optional(),
})
guarded.put('/maintenance/:id', async (c) => {
  const db = c.get('db')
  const existing = db.prepare('SELECT id FROM maintenance_tasks WHERE id = ?').get(c.req.param('id')) as Row | undefined
  if (!existing) return c.json({ error: 'no encontrada' }, 404)
  const body = await c.req.json().catch(() => null)
  const parsed = maintUpdateSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const d = parsed.data
  const hasAid = d.assigneeId !== undefined
  const hasAuid = d.assignedUserId !== undefined

  // Exclusión mutua: asignar uno limpia el otro.
  let finalAid, finalAuid
  let touchAid = hasAid, touchAuid = hasAuid
  if (hasAuid) {
    finalAuid = d.assignedUserId
    finalAid = null // limpia proveedor
    touchAid = true
  } else if (hasAid) {
    finalAid = d.assigneeId
    finalAuid = null // limpia usuario
    touchAuid = true
  } else {
    finalAid = null
    finalAuid = null
  }

  db.prepare(`UPDATE maintenance_tasks SET
    status = COALESCE(?, status),
    assignee_id = CASE WHEN ? THEN ? ELSE assignee_id END,
    assigned_user_id = CASE WHEN ? THEN ? ELSE assigned_user_id END,
    cost = COALESCE(?, cost),
    title = COALESCE(?, title),
    category = COALESCE(?, category),
    expense_tag = COALESCE(?, expense_tag),
    urgent = COALESCE(?, urgent),
    notes = COALESCE(?, notes),
    scheduled_date = CASE WHEN ? THEN ? ELSE scheduled_date END,
    checks = COALESCE(?, checks)
    WHERE id = ?`)
    .run(
      d.status ?? null,
      touchAid ? 1 : 0, finalAid,
      touchAuid ? 1 : 0, finalAuid,
      d.cost ?? null,
      d.title ?? null,
      d.category ?? null,
      d.expenseTag ?? null,
      d.urgent !== undefined ? (d.urgent ? 1 : 0) : null,
      d.notes ?? null,
      d.scheduledDate !== undefined ? 1 : 0, d.scheduledDate ?? null,
      d.checks !== undefined ? JSON.stringify(d.checks) : null,
      existing.id,
    )
  aud(c, 'update', 'maintenance', existing.id, JSON.stringify(Object.keys(d)))
  return c.json({ ok: true, task: db.prepare('SELECT * FROM maintenance_tasks WHERE id = ?').get(existing.id) })
})

/* Token POR ORDEN de trabajo (proveedores): enlace a la vista pública de ESA orden.
   Solo el hash en BD; el plano se devuelve una vez. v12: también token_cipher cifrado
   para poder recuperarlo con GET sin regenerar. */
guarded.post('/maintenance/:id/token', (c) => {
  const db = c.get('db')
  const task = db.prepare('SELECT * FROM maintenance_tasks WHERE id = ?').get(c.req.param('id')) as Row | undefined
  if (!task) return c.json({ error: 'no encontrada' }, 404)
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const rand = Array.from(crypto.randomBytes(16), (b) => alphabet[b % alphabet.length]).join('')
  const token = `kn-wo-${rand}`
  const hash = crypto.createHash('sha256').update(token).digest('hex')
  db.prepare('UPDATE maintenance_tasks SET token_hash = ?, token_cipher = ? WHERE id = ?').run(hash, encryptSecret(db, token), task.id)
  aud(c, 'update', 'maintenance', task.id, 'token creado')
  return c.json({ ok: true, token, path: `/t/${token}` })
})

/* Recupera el enlace activo de la orden sin regenerarlo. */
guarded.get('/maintenance/:id/token', (c) => {
  const db = c.get('db')
  const task = db.prepare('SELECT token_hash, token_cipher FROM maintenance_tasks WHERE id = ?').get(c.req.param('id')) as Row | undefined
  if (!task) return c.json({ error: 'no encontrada' }, 404)
  if (!task.token_hash) return c.json({ path: null })
  const token = decryptSecret(db, task.token_cipher)
  return c.json({ ok: Boolean(token), path: token ? `/t/${token}` : null })
})

guarded.delete('/maintenance/:id/token', (c) => {
  const db = c.get('db')
  db.prepare('UPDATE maintenance_tasks SET token_hash = NULL, token_cipher = NULL WHERE id = ?').run(c.req.param('id'))
  aud(c, 'update', 'maintenance', c.req.param('id'), 'token revocado')
  return c.json({ ok: true })
})

/* Eliminar tarea de mantenimiento no finalizada */
guarded.delete('/maintenance/:id', (c) => {
  const db = c.get('db')
  const existing = db.prepare('SELECT * FROM maintenance_tasks WHERE id = ?').get(c.req.param('id')) as Row | undefined
  if (!existing) return c.json({ error: 'no encontrada' }, 404)
  if (existing.status === 'finalizada') return c.json({ error: 'no se puede eliminar una tarea finalizada', code: 'not-deletable' }, 409)
  db.prepare('DELETE FROM maintenance_tasks WHERE id = ?').run(existing.id)
  removePhotoFiles(existing.photos)
  aud(c, 'delete', 'maintenance', existing.id, `${existing.property_id} ${existing.title}`)
  return c.json({ ok: true })
})

/* ---------------------------------------------------------- Gastos (expenses)
   Gastos mensuales por inmueble (agua, luz, internet, administración, extras).
   Antes vivían solo en memoria del frontend; ahora persisten en BD (issue #207). */
const expenseSchema = z.object({
  propertyId: z.string().min(1),
  type: z.enum(['agua', 'luz', 'internet', 'administración', 'extras', 'limpieza']),
  label: z.string().min(1),
  amount: z.coerce.number().positive(),
  month: z.coerce.number().int().min(0).max(11),
  year: z.coerce.number().int().min(2000).max(2100),
})

guarded.post('/expenses', async (c) => {
  const db = c.get('db')
  const body = await c.req.json().catch(() => null)
  const parsed = expenseSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const d = parsed.data
  if (!db.prepare('SELECT id FROM properties WHERE id = ?').get(d.propertyId)) return c.json({ error: 'inmueble no encontrado' }, 404)
  const id = crypto.randomUUID()
  db.prepare(`INSERT INTO expenses (id, property_id, type, label, amount, month, year, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, d.propertyId, d.type, d.label, d.amount, d.month, d.year, Date.now())
  aud(c, 'create', 'expense', id, `${d.label} ${d.amount}€ ${d.month + 1}/${d.year}`)
  return c.json({ ok: true, expense: db.prepare('SELECT * FROM expenses WHERE id = ?').get(id) }, 201)
})

guarded.put('/expenses/:id', async (c) => {
  const db = c.get('db')
  const existing = db.prepare('SELECT * FROM expenses WHERE id = ?').get(c.req.param('id')) as Row | undefined
  if (!existing) return c.json({ error: 'no encontrado' }, 404)
  const body = await c.req.json().catch(() => null)
  const parsed = expenseSchema.partial().safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const d = parsed.data
  if (d.propertyId && !db.prepare('SELECT id FROM properties WHERE id = ?').get(d.propertyId)) return c.json({ error: 'inmueble no encontrado' }, 404)
  db.prepare(`UPDATE expenses SET
    property_id = COALESCE(?, property_id),
    type = COALESCE(?, type),
    label = COALESCE(?, label),
    amount = COALESCE(?, amount),
    month = COALESCE(?, month),
    year = COALESCE(?, year)
    WHERE id = ?`)
    .run(d.propertyId ?? null, d.type ?? null, d.label ?? null, d.amount ?? null, d.month ?? null, d.year ?? null, existing.id)
  aud(c, 'update', 'expense', existing.id, JSON.stringify(Object.keys(d)))
  return c.json({ ok: true, expense: db.prepare('SELECT * FROM expenses WHERE id = ?').get(existing.id) })
})

guarded.delete('/expenses/:id', (c) => {
  const db = c.get('db')
  const existing = db.prepare('SELECT * FROM expenses WHERE id = ?').get(c.req.param('id')) as Row | undefined
  if (!existing) return c.json({ error: 'no encontrado' }, 404)
  db.prepare('DELETE FROM expenses WHERE id = ?').run(existing.id)
  aud(c, 'delete', 'expense', existing.id, `${existing.label} ${existing.amount}€ ${existing.month + 1}/${existing.year}`)
  return c.json({ ok: true })
})

/* ---------------------------------------------------------- Personas (staff) */
const personSchema = z.object({
  name: z.string().min(1),
  phone: z.string().default(''),
  role: z.enum(['limpieza', 'proveedor']),
  specialty: z.string().default(''),
  hourlyRate: z.coerce.number().min(0).default(10),
})

guarded.post('/people', async (c) => {
  const db = c.get('db')
  const body = await c.req.json().catch(() => null)
  const parsed = personSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const d = parsed.data
  const id = crypto.randomUUID()
  db.prepare('INSERT INTO people (id, name, phone, role, specialty, hourly_rate, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, d.name, d.phone, d.role, d.specialty, d.hourlyRate, Date.now())
  const person = db.prepare('SELECT id, name, phone, role, specialty, hourly_rate, created_at FROM people WHERE id = ?').get(id) as Row
  aud(c, 'create', 'person', id, d.name)
  return c.json({ ok: true, person: { ...person, has_token: false } }, 201)
})

guarded.put('/people/:id', async (c) => {
  const db = c.get('db')
  const existing = db.prepare('SELECT id FROM people WHERE id = ?').get(c.req.param('id')) as Row | undefined
  if (!existing) return c.json({ error: 'no encontrada' }, 404)
  const body = await c.req.json().catch(() => null)
  const parsed = personSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const d = parsed.data
  db.prepare('UPDATE people SET name=?, phone=?, role=?, specialty=?, hourly_rate=? WHERE id=?')
    .run(d.name, d.phone, d.role, d.specialty, d.hourlyRate, existing.id)
  const person = db.prepare('SELECT id, name, phone, role, specialty, hourly_rate, token_hash, created_at FROM people WHERE id = ?').get(existing.id) as Row
  aud(c, 'update', 'person', existing.id, d.name)
  return c.json({ ok: true, person: { ...person, has_token: Boolean(person.token_hash), token_hash: undefined } })
})

guarded.delete('/people/:id', (c) => {
  const db = c.get('db')
  db.prepare('DELETE FROM people WHERE id = ?').run(c.req.param('id'))
  aud(c, 'delete', 'person', c.req.param('id'))
  return c.json({ ok: true })
})

/* Token de acceso por enlace (capability URL): se guarda SOLO el hash; el plano se devuelve una vez.
   REGLA: solo personas de limpieza - los proveedores usan token POR ORDEN de trabajo.
   v12: además del hash se guarda el token en claro CIFRADO (token_cipher, AES-GCM con ENC_KEY)
   para poder recuperarlo y volver a copiarlo (GET) sin regenerar el enlace. */
guarded.post('/people/:id/token', (c) => {
  const db = c.get('db')
  const person = db.prepare('SELECT * FROM people WHERE id = ?').get(c.req.param('id')) as Row | undefined
  if (!person) return c.json({ error: 'no encontrada' }, 404)
  if (person.role !== 'limpieza') return c.json({ error: 'solo limpieza tiene enlace por persona', code: 'not-limpieza' }, 409)
  const slug = person.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/\s+/)[0].replace(/[^a-z]/g, '') || 'user'
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const rand = Array.from(crypto.randomBytes(16), (b) => alphabet[b % alphabet.length]).join('')
  const token = `kn-${slug}-${rand}`
  const hash = crypto.createHash('sha256').update(token).digest('hex')
  db.prepare('UPDATE people SET token_hash = ?, token_cipher = ? WHERE id = ?').run(hash, encryptSecret(db, token), person.id)
  aud(c, 'update', 'person', person.id, 'token creado')
  return c.json({ ok: true, token, path: `/t/${token}` })
})

/* Recupera el enlace activo sin regenerarlo (token en claro cifrado en BD). */
guarded.get('/people/:id/token', (c) => {
  const db = c.get('db')
  const person = db.prepare('SELECT token_hash, token_cipher FROM people WHERE id = ?').get(c.req.param('id')) as Row | undefined
  if (!person) return c.json({ error: 'no encontrada' }, 404)
  if (!person.token_hash) return c.json({ path: null })
  const token = decryptSecret(db, person.token_cipher)
  return c.json({ ok: Boolean(token), path: token ? `/t/${token}` : null })
})

guarded.delete('/people/:id/token', (c) => {
  const db = c.get('db')
  db.prepare('UPDATE people SET token_hash = NULL, token_cipher = NULL WHERE id = ?').run(c.req.param('id'))
  aud(c, 'update', 'person', c.req.param('id'), 'token revocado')
  return c.json({ ok: true })
})

/* Actualización de limpieza (asignación, estado, checks, instrucciones, fotos, confirmación) */
const cleaningUpdateSchema = z.object({
  status: z.enum(['pendiente', 'asignada', 'en-curso', 'archivada']).optional(),
  assigneeIds: z.array(z.string()).max(2).optional(),
  estimatedHours: z.coerce.number().min(0).optional(),
  checks: z.array(z.object({ id: z.string(), label: z.string(), done: z.boolean() })).optional(),
  instructions: z.string().optional(),
  photos: z.array(z.string().refine(isSafeStoredPhotoPath, { message: 'foto inválida' })).optional(),
  workLog: z.array(z.object({ personId: z.string(), hours: z.number() })).optional(),
  supplies: z.array(z.object({ label: z.string(), amount: z.number() })).optional(),
})
guarded.put('/cleanings/:id', async (c) => {
  const db = c.get('db')
  const existing = db.prepare('SELECT * FROM cleanings WHERE id = ?').get(c.req.param('id')) as Row | undefined
  if (!existing) return c.json({ error: 'no encontrada' }, 404)
  const body = await c.req.json().catch(() => null)
  const parsed = cleaningUpdateSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const d = parsed.data
  const currentPhotos = JSON.parse(existing.photos || '[]') as string[]
  if (d.photos?.some((photo) => !isOwnedStoredPhoto(currentPhotos, photo))) return c.json({ error: 'foto no asignable' }, 400)
  const materials = d.supplies ? d.supplies.reduce((a, s) => a + s.amount, 0) : undefined
  db.prepare(`UPDATE cleanings SET
    status = COALESCE(?, status),
    assignee_ids = COALESCE(?, assignee_ids),
    estimated_hours = COALESCE(?, estimated_hours),
    checks = COALESCE(?, checks),
    instructions = COALESCE(?, instructions),
    photos = COALESCE(?, photos),
    work_log = COALESCE(?, work_log),
    supplies = COALESCE(?, supplies),
    materials = COALESCE(?, materials)
    WHERE id = ?`)
    .run(
      d.status ?? null,
      d.assigneeIds ? JSON.stringify(d.assigneeIds) : null,
      d.estimatedHours ?? null,
      d.checks ? JSON.stringify(d.checks) : null,
      d.instructions ?? null,
      d.photos ? JSON.stringify(d.photos) : null,
      d.workLog ? JSON.stringify(d.workLog) : null,
      d.supplies ? JSON.stringify(d.supplies) : null,
      materials ?? null,
      existing.id,
    )
  const cleaning = db.prepare('SELECT * FROM cleanings WHERE id = ?').get(existing.id) as CleaningRow
  if (cleaning.status === 'archivada') syncCleaningExpense(db, cleaning)
  else removeCleaningExpense(db, cleaning.id)
  aud(c, 'update', 'cleaning', existing.id, JSON.stringify(Object.keys(d)))
  return c.json({ ok: true, cleaning })
})

/* Eliminar una limpieza (issues #40 y #210): cualquier estado, con confirmación
   en el cliente que avisa de que se pierden horas, productos y fotos. Borra el
   gasto de limpieza vinculado (#209). No toca la reserva de origen. */
guarded.delete('/cleanings/:id', (c) => {
  const db = c.get('db')
  const existing = db.prepare('SELECT * FROM cleanings WHERE id = ?').get(c.req.param('id')) as Row | undefined
  if (!existing) return c.json({ error: 'no encontrada' }, 404)
  removeCleaningExpense(db, existing.id)
  db.prepare('DELETE FROM cleanings WHERE id = ?').run(existing.id)
  removePhotoFiles(existing.photos)
  aud(c, 'delete', 'cleaning', existing.id, `${existing.property_id} ${existing.date}`)
  return c.json({ ok: true })
})

/* Preferencias de la app (admin): horarios, umbral batería, limpieza automática */
const settingsSchema = z.object({
  checkInTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  checkOutTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  batteryThreshold: z.coerce.number().int().min(5).max(90).optional(),
  autoCleaning: z.boolean().optional(),
  lookaheadDays: z.coerce.number().int().min(1).max(30).optional(),
})
guarded.put('/config/settings', async (c) => {
  if (c.get('user').role !== 'admin') return c.json({ error: 'solo admin' }, 403)
  const body = await c.req.json().catch(() => null)
  const parsed = settingsSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const db = c.get('db')
  const d = parsed.data
  if (d.checkInTime) kvSet(db, 'set_checkin', d.checkInTime)
  if (d.checkOutTime) kvSet(db, 'set_checkout', d.checkOutTime)
  if (d.batteryThreshold !== undefined) kvSet(db, 'set_battery', String(d.batteryThreshold))
  if (d.autoCleaning !== undefined) kvSet(db, 'set_autoclean', d.autoCleaning ? '1' : '0')
  if (d.lookaheadDays !== undefined) kvSet(db, 'set_lookahead', String(d.lookaheadDays))
  return c.json({ ok: true })
})

/* Maestro de categorías de mantenimiento */
const categoriesSchema = z.object({
  categories: z.array(z.object({ key: z.string().min(1), label: z.string().min(1), icon: z.string().default('wrench') })).min(1),
})
guarded.put('/config/categories', async (c) => {
  if (c.get('user').role !== 'admin') return c.json({ error: 'solo admin' }, 403)
  const body = await c.req.json().catch(() => null)
  const parsed = categoriesSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  kvSet(c.get('db'), 'maint_categories', JSON.stringify(parsed.data.categories))
  return c.json({ ok: true })
})

/* ------------------------------------------- API pública por token (personal) */
function personByToken(db: DB, token: string): Row | undefined {
  const hash = crypto.createHash('sha256').update(token).digest('hex')
  return db.prepare('SELECT id, name, phone, role, specialty, hourly_rate FROM people WHERE token_hash = ?').get(hash) as Row | undefined
}

function taskByToken(db: DB, token: string): Row | undefined {
  const hash = crypto.createHash('sha256').update(token).digest('hex')
  return db.prepare('SELECT * FROM maintenance_tasks WHERE token_hash = ?').get(hash) as Row | undefined
}

app.get('/api/t/:token', (c) => {
  const person = personByToken(prodDb, c.req.param('token'))
  if (person) {
    // Solo los inmuebles con limpieza vigente asignada a esta persona.
    const props = personProperties(prodDb, person.id)
    const cleanings = (prodDb.prepare(
      `SELECT * FROM cleanings x
       WHERE x.status != 'archivada'
         AND ${assignedSql('x')}
       ORDER BY x.date`,
    ).all(person.id) as Row[])
      .map((cl) => hydrateCleaning(cl as CleaningRow, props))
    return c.json(signMediaPayload({ type: 'person', person, cleanings, properties: props }))
  }
  // Token POR ORDEN de trabajo (proveedor): la orden + su inmueble + su asignado
  const task = taskByToken(prodDb, c.req.param('token'))
  if (!task) return c.json({ error: 'enlace no válido' }, 404)
  const prop = prodDb.prepare('SELECT id, name, address, photo, instructions FROM properties WHERE id = ?').get(task.property_id)
  const assignee = task.assignee_id
    ? prodDb.prepare('SELECT id, name, phone, specialty FROM people WHERE id = ?').get(task.assignee_id)
    : null
  return c.json(signMediaPayload(workOrderPayload(task, prop, assignee)))
})

/* Acciones del proveedor sobre la orden (checks / fotos / finalizar) */
const woActionSchema = z.object({
  action: z.enum(['toggle-check', 'complete', 'reopen']),
  checkId: z.string().optional(),
  cost: z.number().nullable().optional(),
  notes: z.string().optional(),
})
app.post('/api/t/:token/task', async (c) => {
  const task = taskByToken(prodDb, c.req.param('token'))
  if (!task) return c.json({ error: 'enlace no válido' }, 404)
  const body = await c.req.json().catch(() => null)
  const parsed = woActionSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const d = parsed.data
  if (d.action === 'toggle-check') {
    const checks = JSON.parse(task.checks || '[]') as Array<{ id: string; done: boolean }>
    const k = checks.find((x) => x.id === d.checkId)
    if (k) k.done = !k.done
    prodDb.prepare('UPDATE maintenance_tasks SET checks = ? WHERE id = ?').run(JSON.stringify(checks), task.id)
  } else if (d.action === 'complete') {
    const checks = (JSON.parse(task.checks || '[]') as Array<{ id: string; done: boolean }>).map((k) => ({ ...k, done: true }))
    prodDb.prepare("UPDATE maintenance_tasks SET status = 'finalizada', cost = COALESCE(?, cost), notes = COALESCE(?, notes), checks = ? WHERE id = ?")
      .run(d.cost ?? null, d.notes ?? null, JSON.stringify(checks), task.id)
  } else if (d.action === 'reopen') {
    prodDb.prepare("UPDATE maintenance_tasks SET status = 'asignada' WHERE id = ?").run(task.id)
  }
  const updated = prodDb.prepare('SELECT * FROM maintenance_tasks WHERE id = ?').get(task.id) as Row
  return c.json(signMediaPayload({ ok: true, task: { ...updated, checks: JSON.parse(updated.checks || '[]'), photos: JSON.parse(updated.photos || '[]'), token_hash: undefined } }))
})

app.post('/api/t/:token/task/photo', async (c) => {
  if (auth.rateLimitAction(prodDb, 'photo:token', c, 20)) return c.json({ error: 'demasiadas subidas, espera 1 minuto' }, 429)
  const task = taskByToken(prodDb, c.req.param('token'))
  if (!task) return c.json({ error: 'enlace no válido' }, 404)
  const body = await c.req.parseBody().catch(() => null)
  const file = body?.photo
  if (!file || !(file instanceof File)) return c.json({ error: 'falta el fichero (campo photo)' }, 400)
  const ext = PHOTO_MIME[file.type]
  if (!ext) return c.json({ error: 'formato' }, 400)
  if (file.size > 10 * 1024 * 1024) return c.json({ error: 'grande' }, 400)
  const buffer = Buffer.from(await file.arrayBuffer())
  if (!validatePhotoMagic(buffer, ext)) return c.json({ error: 'contenido inválido' }, 400)
  const photosDir = join(config.dataDir, 'photos')
  ensurePrivateDir(photosDir)
  const filename = `maint-${task.id}-${crypto.randomUUID()}.${ext}`
  writeFileSync(join(photosDir, filename), buffer)
  // Se relee tras los await: otra subida puede haber añadido fotos entre medias
  const current = prodDb.prepare('SELECT photos FROM maintenance_tasks WHERE id = ?').get(task.id) as Row | undefined
  const photos = JSON.parse(current?.photos || '[]')
  photos.push(`/photos/${filename}`)
  prodDb.prepare('UPDATE maintenance_tasks SET photos = ? WHERE id = ?').run(JSON.stringify(photos), task.id)
  const updated = prodDb.prepare('SELECT * FROM maintenance_tasks WHERE id = ?').get(task.id) as Row
  return c.json(signMediaPayload({ ok: true, task: { ...updated, checks: JSON.parse(updated.checks || '[]'), photos: JSON.parse(updated.photos || '[]'), token_hash: undefined } }))
})

app.post('/api/t/:token/cleanings/:id/photo', async (c) => {
  if (auth.rateLimitAction(prodDb, 'photo:token', c, 20)) return c.json({ error: 'demasiadas subidas, espera 1 minuto' }, 429)
  const person = personByToken(prodDb, c.req.param('token'))
  if (!person) return c.json({ error: 'enlace no válido' }, 404)
  const cl = prodDb.prepare('SELECT * FROM cleanings WHERE id = ?').get(c.req.param('id')) as Row | undefined
  if (!cl) return c.json({ error: 'no encontrada' }, 404)
  if (!isAssignedTo(cl.assignee_ids, person.id)) return c.json({ error: 'no asignada' }, 403)
  const body = await c.req.parseBody().catch(() => null)
  const file = body?.photo
  if (!file || !(file instanceof File)) return c.json({ error: 'falta el fichero (campo photo)' }, 400)
  const res = await saveCleaningPhoto(prodDb, cl.id, file)
  if (res.error) return c.json({ error: res.error }, res.status)
  return c.json(signMediaPayload({ ok: true, cleaning: res.cleaning }))
})

const tokenActionSchema = z.object({
  action: z.enum(['toggle-check', 'complete']),
  checkId: z.string().optional(),
  workLog: z.array(z.object({ personId: z.string(), hours: z.number() })).optional(),
  supplies: z.array(z.object({ label: z.string(), amount: z.number() })).optional(),
})
app.post('/api/t/:token/cleanings/:id', async (c) => {
  const person = personByToken(prodDb, c.req.param('token'))
  if (!person) return c.json({ error: 'enlace no válido' }, 404)
  const cl = prodDb.prepare('SELECT * FROM cleanings WHERE id = ?').get(c.req.param('id')) as Row | undefined
  if (!cl) return c.json({ error: 'no encontrada' }, 404)
  if (!isAssignedTo(cl.assignee_ids, person.id)) return c.json({ error: 'no asignada' }, 403)
  const body = await c.req.json().catch(() => null)
  const parsed = tokenActionSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const d = parsed.data

  if (d.action === 'toggle-check') {
    let checks: Array<{ id: string; done: boolean }> = JSON.parse(cl.checks || '[]')
    // Limpiezas antiguas con checks vacíos: hidratar del checklist del inmueble ANTES de tocar
    if (checks.length === 0) {
      const prop = prodDb.prepare('SELECT checklist FROM properties WHERE id = ?').get(cl.property_id) as { checklist: string } | undefined
      checks = (JSON.parse(prop?.checklist || '[]') as string[]).map((label, i) => ({ id: `chk-${i}`, label, done: false }))
    }
    const k = checks.find((x) => x.id === d.checkId)
    if (k) k.done = !k.done
    prodDb.prepare('UPDATE cleanings SET checks = ? WHERE id = ?').run(JSON.stringify(checks), cl.id)
  } else if (d.action === 'complete') {
    const supplies = d.supplies ?? []
    const materials = supplies.reduce((a, s) => a + s.amount, 0)
    const checks = (JSON.parse(cl.checks || '[]') as Array<{ id: string; done: boolean }>).map((k) => ({ ...k, done: true }))
    prodDb.prepare("UPDATE cleanings SET status = 'archivada', work_log = ?, supplies = ?, materials = ?, checks = ? WHERE id = ?")
      .run(JSON.stringify(d.workLog ?? []), JSON.stringify(supplies), materials, JSON.stringify(checks), cl.id)
    syncCleaningExpense(prodDb, prodDb.prepare('SELECT * FROM cleanings WHERE id = ?').get(cl.id) as CleaningRow)
  }
  const updated = prodDb.prepare('SELECT * FROM cleanings WHERE id = ?').get(cl.id)
  return c.json(signMediaPayload({ ok: true, cleaning: updated }))
})

const PHOTO_MIME: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }

/* Valida magic bytes del contenido real (no confía solo en file.type) */
const PHOTO_MAGIC: Record<string, (b: Buffer) => boolean> = {
  jpg: (b) => b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF,
  png: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47,
  webp: (b) => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50,
}
function validatePhotoMagic(buffer: Buffer, ext: string): boolean {
  const check = PHOTO_MAGIC[ext]
  if (!check) return false
  if (buffer.length < 12) return false
  return check(buffer)
}

/* Subida de foto de limpieza: guarda fichero y lo añade a cleaning.photos */
async function saveCleaningPhoto(db: DB, cleaningId: string, file: File): Promise<{ error?: string; status?: 400 | 404; cleaning?: Row }> {
  const cl = db.prepare('SELECT * FROM cleanings WHERE id = ?').get(cleaningId) as Row | undefined
  if (!cl) return { error: 'no encontrada', status: 404 }
  const ext = PHOTO_MIME[file.type]
  if (!ext) return { error: 'formato', status: 400 }
  if (file.size > 10 * 1024 * 1024) return { error: 'grande', status: 400 }
  const buffer = Buffer.from(await file.arrayBuffer())
  if (!validatePhotoMagic(buffer, ext)) return { error: 'contenido inválido', status: 400 }
  const photosDir = join(config.dataDir, 'photos')
  ensurePrivateDir(photosDir)
  const filename = `clean-${cleaningId}-${crypto.randomUUID()}.${ext}`
  writeFileSync(join(photosDir, filename), buffer)
  // Se relee tras los await: otra subida puede haber añadido fotos entre medias
  const current = db.prepare('SELECT photos FROM cleanings WHERE id = ?').get(cleaningId) as Row | undefined
  const photos = JSON.parse(current?.photos || '[]')
  photos.push(`/photos/${filename}`)
  db.prepare('UPDATE cleanings SET photos = ? WHERE id = ?').run(JSON.stringify(photos), cleaningId)
  return { cleaning: db.prepare('SELECT * FROM cleanings WHERE id = ?').get(cleaningId) as Row }
}

/* Subida de avatar de perfil (multipart, campo 'avatar', máx 2 MB, crop 1:1) */
guarded.post('/avatar', async (c) => {
  if (auth.rateLimitAction(c.get('db'), 'avatar:user', c, 10)) return c.json({ error: 'demasiadas subidas' }, 429)
  const body = await c.req.parseBody().catch(() => null)
  const file = body?.avatar
  if (!file || !(file instanceof File)) return c.json({ error: 'falta el fichero (campo avatar)' }, 400)
  const ext = PHOTO_MIME[file.type]
  if (!ext) return c.json({ error: 'formato no válido (jpg/png/webp)' }, 400)
  if (file.size > 2 * 1024 * 1024) return c.json({ error: 'máximo 2 MB' }, 400)
  const buffer = Buffer.from(await file.arrayBuffer())
  if (!validatePhotoMagic(buffer, ext)) return c.json({ error: 'contenido inválido' }, 400)

  const avatarsDir = join(config.dataDir, 'avatars')
  ensurePrivateDir(avatarsDir)
  const userId = c.get('user').id
  const filename = `${userId}.${ext}`
  writeFileSync(join(avatarsDir, filename), buffer)

  // Borra el avatar anterior si era de otro formato
  for (const e of ['jpg', 'png', 'webp']) {
    if (e !== ext) { try { unlinkSync(join(avatarsDir, `${userId}.${e}`)) } catch { /* noop */ } }
  }
  const avatarPath = `/avatars/${filename}`
  c.get('db').prepare('UPDATE users SET avatar = ? WHERE id = ?').run(avatarPath, userId)
  const user = { ...c.get('user'), avatar: avatarPath }
  return c.json({ ok: true, user })
})

guarded.post('/cleanings/:id/photo', async (c) => {
  if (auth.rateLimitAction(c.get('db'), 'photo:cleaning', c, 20)) return c.json({ error: 'demasiadas subidas, espera 1 minuto' }, 429)
  const db = c.get('db')
  const body = await c.req.parseBody().catch(() => null)
  const file = body?.photo
  if (!file || !(file instanceof File)) return c.json({ error: 'falta el fichero (campo photo)' }, 400)
  const res = await saveCleaningPhoto(db, c.req.param('id'), file)
  if (res.error) return c.json({ error: res.error }, res.status)
  return c.json({ ok: true, cleaning: res.cleaning })
})

/* Subida de foto del inmueble (multipart, campo 'photo', máx 10 MB) */
guarded.post('/properties/:id/photo', async (c) => {
  if (auth.rateLimitAction(c.get('db'), 'photo:property', c, 20)) return c.json({ error: 'demasiadas subidas, espera 1 minuto' }, 429)
  const db = c.get('db')
  const existing = db.prepare('SELECT * FROM properties WHERE id = ?').get(c.req.param('id')) as Row | undefined
  if (!existing) return c.json({ error: 'no encontrado' }, 404)
  const body = await c.req.parseBody().catch(() => null)
  const file = body?.photo
  if (!file || !(file instanceof File)) return c.json({ error: 'falta el fichero (campo photo)' }, 400)
  const ext = PHOTO_MIME[file.type]
  if (!ext) return c.json({ error: 'formato' }, 400)
  if (file.size > 10 * 1024 * 1024) return c.json({ error: 'grande' }, 400)
  const buffer = Buffer.from(await file.arrayBuffer())
  if (!validatePhotoMagic(buffer, ext)) return c.json({ error: 'contenido inválido' }, 400)

  const photosDir = join(config.dataDir, 'photos')
  ensurePrivateDir(photosDir)
  const filename = `${existing.id}-${Date.now()}.${ext}`
  writeFileSync(join(photosDir, filename), buffer)

  // Borra la foto anterior si era nuestra (/photos/...)
  if (existing.photo?.startsWith('/photos/')) {
    removeStoredPhoto(photosDir, existing.photo)
  }
  const photoPath = `/photos/${filename}`
  db.prepare('UPDATE properties SET photo = ? WHERE id = ?').run(photoPath, existing.id)
  const property = db.prepare('SELECT * FROM properties WHERE id = ?').get(existing.id) as Row
  aud(c, 'update', 'property', existing.id, existing.name)
  return c.json({ ok: true, property: { ...property, checklist: JSON.parse(property.checklist) } })
})

let syncing = false
const onSyncNews = (prop: string, items: IcsReservation[]) => alerts.notifyReservasNuevas(prodDb, prop, items)
const onSyncCancelled = (prop: string, items: CancelledBooking[]) => {
  alerts.notifyReservasCanceladas(prodDb, items)
  // Aviso en vivo del banner (#340): estas cancelaciones llegan del job o del
  // feed, no de una mutacion HTTP, asi que el middleware no emite por si solo.
  hub.broadcast('cancellations')
}
const onSyncShortened = (_prop: string, items: ReservaAcortadaItem[]) => {
  alerts.notifyReservasAcortadas(prodDb, items)
  hub.broadcast('reservations')
}

/* Cruce del scraper + aviso SSE si trajo cambios de reserva. */
const syncAirbnbConAvisos = async () => {
  const res = await syncAirbnb(prodDb)
  if (res.canceladas.length > 0) hub.broadcast('cancellations')
  if (res.acortadas.length > 0) hub.broadcast('reservations')
  return res
}
guarded.post('/sync', async (c) => {
  if (c.get('user').is_demo) return c.json({ ok: true, results: [] })
  if (auth.rateLimitAction(prodDb, 'sync', c, 5)) return c.json({ error: 'demasiadas sincronizaciones, espera 1 minuto' }, 429)
  if (syncing) return c.json({ error: 'ya hay una sincronización en curso' }, 409)
  syncing = true
  try {
    const results = await syncAll(prodDb, { onNews: onSyncNews, onCancelled: onSyncCancelled, onShortened: onSyncShortened })
    // Cruce inmediato (#330): resuelve el estado Airbnb real (p. ej. solicitud
    // pendiente de aprobación) en vez de esperar al job horario
    await syncAirbnbConAvisos().catch((e) => console.error('[keynest] airbnb post-sync error:', e.message))
    return c.json({ ok: true, results })
  } finally {
    syncing = false
  }
})

guarded.get('/sync/status', (c) => c.json(syncStatus(c.get('db'))))

/* ------------------------------------------- Backups automáticos (solo admin) */
const backupConfigSchema = z.object({
  enabled: z.boolean().optional(),
  retentionDays: z.coerce.number().int().min(1).max(90).optional(),
})
guarded.get('/config/backup', (c) => {
  if (c.get('user').role !== 'admin') return c.json({ error: 'solo admin' }, 403)
  return c.json(getBackupConfig(prodDb))
})
guarded.put('/config/backup', async (c) => {
  if (c.get('user').role !== 'admin') return c.json({ error: 'solo admin' }, 403)
  const body = await c.req.json().catch(() => null)
  const parsed = backupConfigSchema.safeParse(body)
  if (!parsed.success) return c.json({ error: 'formato inválido' }, 400)
  const config = setBackupConfig(prodDb, parsed.data)
  aud(c, 'update', 'config', 'backup', JSON.stringify(parsed.data))
  return c.json({ ok: true, config })
})
guarded.post('/backup/run', async (c) => {
  if (c.get('user').role !== 'admin') return c.json({ error: 'solo admin' }, 403)
  const result = await runBackup(prodDb, config.dataDir)
  if ('error' in result) return c.json({ error: result.error, detail: result.detail }, 400)
  cleanOldBackups(config.dataDir, 'keynest.db', getBackupConfig(prodDb).retentionDays)
  aud(c, 'create', 'backup', '', result.path)
  return c.json({ ok: true, path: result.path, bytes: result.bytes })
})

const pkgJson = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'))
// Versión del propio servidor (anti pantalla-negra, webapp-shell): PÚBLICA (se
// registra antes de `app.route('/api', guarded)`) y sin estado. `build` =
// release-id marcado tras cada deploy (cambia en cada despliegue) o fallback a
// BUILD_SHA/versión para que la firma no sea estable.
app.get('/api/version', (c) =>
  c.json({
    version: pkgJson.version,
    build: currentId() || process.env.BUILD_SHA || pkgJson.version,
    pendingUpdate: consumePendingUpdate(c.get('db')),
  }),
)

// Persistencia de alertas descartadas en servidor (multi-dispositivo, #140).
// El cliente envía los IDs de notificaciones que quiere descartar; el servidor
// los fusiona con los ya guardados en `users.dismissed_notifs`.
app.put('/api/notifications/dismiss', auth.requireAuth(prodDb, demoDb), async (c) => {
  const body = await c.req.json<{ ids?: unknown }>().catch(() => null)
  if (!body || !Array.isArray(body.ids)) return c.json({ error: 'ids requerido (array)' }, 400)
  const ids = (body.ids as unknown[]).filter((x): x is string => typeof x === 'string')
  if (ids.length === 0) return c.json({ ok: true, count: 0 })
  const db = c.get('db')
  const user = c.get('user')
  const current = db.prepare('SELECT dismissed_notifs FROM users WHERE id = ?').get(user.id) as { dismissed_notifs: string } | undefined
  const existing = new Set(current?.dismissed_notifs ? JSON.parse(current.dismissed_notifs) : [])
  for (const id of ids) existing.add(id)
  const merged = JSON.stringify([...existing])
  db.prepare('UPDATE users SET dismissed_notifs = ? WHERE id = ?').run(merged, user.id)
  return c.json({ ok: true, count: ids.length })
})

app.route('/api', guarded)

app.get('/health', (c) => {
  const dbOk = prodDb.prepare('SELECT 1').get() ? 'connected' : 'error'
  return c.json({ status: dbOk === 'connected' ? 'ok' : 'degraded', uptime: process.uptime(), db: dbOk })
})

app.get('/api/system/info', auth.requireAdmin(prodDb, demoDb), (c) => {
  const cpuInfo = cpus()
  const distro = platform() === 'linux' && existsSync('/etc/os-release')
    ? (() => { try { return readFileSync('/etc/os-release', 'utf8').match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1] || '' } catch { return '' } })()
    : ''
  return c.json({
    version: pkgJson.version,
    nodeVersion: process.version.replace(/^v/, ''),
    os: platform(),
    arch: osArch(),
    distro,
    kernel: `${type()} ${release()}`,
    cpuModel: cpuInfo[0]?.model || '',
    cpuCores: cpuInfo.length,
    memTotalMb: Math.round(totalmem() / 1024 / 1024),
    uptimeS: Math.round(process.uptime()),
    hostname: hostname(),
    demo: c.get('user')?.is_demo ?? false,
  })
})

/* ------------------------------------------------------------- estático SPA */
// Headers de caché (webapp-shell actualizaciones.md): index.html/sw.js se
// revalidan siempre (no-cache) para que un despliegue se vea al recargar;
// /assets/* (hash Vite) son inmutables; manifest/iconos caché corta.
app.use('/*', (c, next) => {
  const p = c.req.path
  if (p.startsWith('/api/') || p.startsWith('/photos/') || p.startsWith('/avatars/')) return next()
  if (p.startsWith('/assets/')) c.header('Cache-Control', 'public, max-age=31536000, immutable')
  else if (p === '/' || p === '/index.html' || p === '/sw.js') c.header('Cache-Control', 'no-cache')
  else if (p === '/manifest.webmanifest' || p.endsWith('.png')) c.header('Cache-Control', 'max-age=3600')
  return next()
})
app.use('/assets/*', serveStatic({ root: config.staticDir }))
registerMediaRoutes(app, { dataDir: config.dataDir, prodDb, demoDb })
app.use('/*', serveStatic({ root: config.staticDir }))
// index.html se lee EN CADA PETICIÓN: tras un deploy (rsync/tar) no hace falta reiniciar
app.get('*', (c) => {
  if (c.req.path.startsWith('/api/')) return c.json({ error: 'no encontrado' }, 404)
  try {
    c.header('Cache-Control', 'no-cache')
    const html = readFileSync(join(config.staticDir, 'index.html'), 'utf8')
    return c.html(html)
  } catch {
    return c.text('frontend no desplegado', 503)
  }
})

/* ------------------------------------------------------------------- jobs */
/* Borrado de fotos de limpieza expiradas (> 1 mes desde la fecha de limpieza).
 * Las fotos se conservan 1 mes como indica la UI; tras ese plazo se borran
 * los ficheros de disco y se limpia el array photos en la BD. */
function purgeExpiredPhotos(db: DB, dataDir: string) {
  const photosDir = join(dataDir, 'photos')
  const now = new Date()
  const cutoff = new Date(now)
  cutoff.setMonth(cutoff.getMonth() - 1)
  const cutoffStr = cutoff.toISOString().slice(0, 10) // YYYY-MM-DD

  const expired = db.prepare(
    "SELECT id, photos FROM cleanings WHERE date < ? AND photos != '[]'"
  ).all(cutoffStr) as Row[]

  let deleted = 0
  for (const c of expired) {
    const photos = JSON.parse(c.photos || '[]')
    for (const p of photos) {
      if (removeStoredPhoto(photosDir, p)) deleted++
    }
    db.prepare("UPDATE cleanings SET photos = '[]' WHERE id = ?").run(c.id)
  }
  if (expired.length > 0) {
    console.log(`[photos] purgado: ${expired.length} limpiezas, ${deleted} ficheros`)
  }
  return { cleanings: expired.length, files: deleted }
}

const runSync = async () => {
  await syncAll(prodDb, { onNews: onSyncNews, onCancelled: onSyncCancelled, onShortened: onSyncShortened }).catch((e) => console.error('[sync] error job:', e.message))
  // Cruce inmediato (#330): el snapshot del scraper suele llegar antes que el
  // iCal, así que el estado real puede resolverse en el mismo ciclo
  await syncAirbnbConAvisos().catch((e) => console.error('[keynest] airbnb post-sync error:', e.message))
  try { removeCancelledPhotos(prodDb, join(config.dataDir, 'photos')) } catch (err) { console.error('[keynest] cancelled photos error:', (err as Error).message) }
}
setTimeout(runSync, 5000) // sync inicial al arrancar
try { purgeExpiredPhotos(prodDb, config.dataDir) } catch { /* noop */ } // purge fotos expiradas al arrancar
setInterval(runSync, config.syncIntervalMs)
setInterval(() => { auth.cleanExpiredSessions(prodDb); auth.cleanExpiredLoginAttempts(prodDb); auth.cleanExpiredRateLimits(prodDb); auth.cleanExpiredRateLimits(demoDb) }, 3600 * 1000)
setInterval(() => {
  try { prodDb.pragma('wal_checkpoint(TRUNCATE)'); demoDb.pragma('wal_checkpoint(TRUNCATE)') } catch { /* noop */ }
  flushNotificationQueue(prodDb).catch((err) => console.error('[keynest] flush cola push error:', err.message))
  try { purgeExpiredPhotos(prodDb, config.dataDir) } catch (err) { console.error('[keynest] purge photos error:', (err as Error).message) }
}, 3600 * 1000)

/* Alertas push: Tedee cada 5 min (anti-rebote 3 ticks), reservas del día a
 * las 09:00, transacciones abonadas (24h post check-in) a las 09:00 y
 * limpiezas pendientes a las 12:00 (hora local del CT). */
const tedeeChecker = alerts.createTedeeChecker({ db: prodDb })
setTimeout(() => tedeeChecker.check().catch((e) => console.error('[keynest] tedee check error:', e.message)), 10000)
setInterval(() => tedeeChecker.check().catch((e) => console.error('[keynest] tedee check error:', e.message)), 5 * 60 * 1000)

/* Cruce Airbnb (guests+amount) + aviso de sesión muerta, cada hora y tras cada sync iCal (#330) */
const runAirbnb = () => syncAirbnbConAvisos().catch((e) => console.error('[keynest] airbnb job error:', e.message))
setTimeout(runAirbnb, 8000)
setInterval(runAirbnb, 3600 * 1000)

/* Plazos de Airbnb (#298): ingesta de transferencias + aviso por cada abono
   nuevo. Va pegado al cruce de reservas para que el reservation_id ya exista. */
const runPagos = () => {
  sincronizarPagos(prodDb, notifyUsers).catch((e) => console.error('[keynest] pagos job error:', e.message))
}
setTimeout(runPagos, 12000)
setInterval(runPagos, 3600 * 1000)
alerts.scheduleDaily(9, () => alerts.checkReservasHoy(prodDb), 'reservas-hoy')
alerts.scheduleDaily(9, () => alerts.checkTransacciones(prodDb, notifyUsers), 'transacciones')
alerts.scheduleDaily(9, () => alerts.checkMantenimientoRecordatorios(prodDb, notifyUsers), 'mantenimiento-recordatorio')
alerts.scheduleDaily(12, () => alerts.checkLimpiezas(prodDb), 'limpiezas-pendientes')

/* Refresco diario del dataset demo (#347), antes del backup de las 03:00 */
alerts.scheduleDaily(2, () => reseedDemo(demoDb), 'demo-reseed')

/* Backup diario a las 03:00 si está habilitado */
alerts.scheduleDaily(3, async () => {
  const cfg = getBackupConfig(prodDb)
  if (!cfg.enabled) return
  const result = await runBackup(prodDb, config.dataDir)
  if ('ok' in result) {
    cleanOldBackups(config.dataDir, 'keynest.db', cfg.retentionDays)
    console.log(`[backup] creado: ${result.path}`)
  } else {
    console.error('[backup] error:', result.error)
  }
}, 'backup-diario')

serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`[keynest] escuchando en :${info.port} (static: ${config.staticDir}, data: ${config.dataDir})`)
})

process.on('SIGTERM', () => { hub.shutdown(); prodDb.close(); demoDb.close(); process.exit(0) })
process.on('SIGINT', () => { hub.shutdown(); prodDb.close(); demoDb.close(); process.exit(0) })
