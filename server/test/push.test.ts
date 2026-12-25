// push.test.js - motor Web Push (notifyUsers, preferencias, quiet hours,
// borrado 404/410, demo) y motor de alertas de Keynest (checkin/checkout,
// reservas nuevas con anti-spam, Tedee offline/batería, limpiezas pendientes).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agent } from 'node:https'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as webpush from 'web-push'
import { openDb } from '../src/db.js'
import type { DB } from '../src/db.js'
import { configurePush, notifyUsers, flushNotificationQueue, _setSendFn, _resetForTests } from '../src/push.js'
import {
  checkReservasHoy,
  notifyReservasNuevas,
  notifyReservasAcortadas,
  createTedeeChecker,
  checkLimpiezas,
  checkTransacciones,
  hoyLocal,
} from '../src/alerts.js'

// ical mockeado a nivel de módulo: controlamos las reservas que "vienen" del
// ICS en el test de syncAll sin red ni parsing real.
vi.mock('../src/ical.js', () => ({
  fetchIcs: vi.fn(async () => 'BEGIN:VCALENDAR\nEND:VCALENDAR'),
  parseIcs: vi.fn(() => []),
  icsToReservations: vi.fn(() => []),
}))

// Par VAPID real (setVapidDetails valida formato; claves fake no pasan).
const KEYS = webpush.generateVAPIDKeys()
function configura() {
  process.env.VAPID_PUBLIC_KEY = KEYS.publicKey
  configurePush({ publicKey: KEYS.publicKey, privateKey: KEYS.privateKey, subject: 'mailto:test@example.com' })
}

let dir: string
let db: DB
beforeEach(() => {
  _resetForTests()
  dir = mkdtempSync(join(tmpdir(), 'keynest-push-test-'))
  db = openDb(dir, 'test.db')
})
afterEach(() => {
  _resetForTests()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

function insertUser(username: string, language = 'es') {
  const id = crypto.randomUUID()
  db.prepare("INSERT INTO users (id, username, password_hash, language, role, created_at) VALUES (?, ?, 'x', ?, 'user', ?)").run(
    id,
    username,
    language,
    Date.now()
  )
  return id
}

function insertSub(userId: string, endpoint = `https://push.example.com/${crypto.randomUUID()}`) {
  const now = Date.now()
  db.prepare(
    'INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(crypto.randomUUID(), userId, endpoint, 'p', 'a', now, now)
  return endpoint
}

function insertProperty(name = 'Carmen', ownerId: string | null = null) {
  const id = crypto.randomUUID()
  db.prepare(
    "INSERT INTO properties (id, slug, name, owner_id, created_at) VALUES (?, ?, ?, ?, ?)"
  ).run(id, name.toLowerCase() + '-' + id.slice(0, 6), name, ownerId, Date.now())
  return id
}

function insertReservation(propertyId: string, { uid = crypto.randomUUID(), checkin, checkout, summary = 'Airbnb (AB12)' }: { uid?: string; checkin: string; checkout: string; summary?: string }) {
  db.prepare(
    'INSERT INTO reservations (id, property_id, uid, checkin, checkout, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(crypto.randomUUID(), propertyId, uid, checkin, checkout, summary, Date.now())
}

function captura() {
  const llamadas: Array<Record<string, any>> = []
  return { llamadas, notifyFn: (db: any, tipo: string, datos: any, opciones: any) => llamadas.push({ tipo, datos, opciones }) }
}

describe('schema', () => {
  it('crea las tablas push sin tocar las existentes', () => {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name)
    for (const t of ['push_subscriptions', 'notification_preferences', 'notification_quiet_hours', 'notification_queue']) {
      expect(tables).toContain(t)
    }
    expect(tables).toContain('reservations')
    expect(tables).toContain('cleanings')
  })
})

describe('motor notifyUsers', () => {
  it('descarta una suscripción no HTTPS sin invocar el envío', async () => {
    const userId = insertUser('ana')
    insertSub(userId, 'http://127.0.0.1/push')
    let calls = 0
    _setSendFn(async () => { calls++ })
    configura()

    const result = await notifyUsers(db, [userId], 'tedee_offline', { nombre: 'Portal' }, { severity: 'critical' })

    expect(calls).toBe(0)
    expect(result.fallidos).toBe(1)
    expect(result.enviados).toBe(0)
  })

  it('usa un agente con destinos públicos validados y timeout', async () => {
    const userId = insertUser('ana')
    insertSub(userId)
    let options: any
    _setSendFn(async (_sub, _payload, opts) => { options = opts })
    configura()

    await notifyUsers(db, [userId], 'tedee_offline', { nombre: 'Portal' }, { severity: 'critical' })

    expect(options.timeout).toBe(10000)
    expect(options.agent).toBeInstanceOf(Agent)
    const lookup = options.agent.options.lookup
    expect(typeof lookup).toBe('function')
    const error = await new Promise<Error | null>((resolve) => {
      lookup('127.0.0.1', { all: false }, (err: Error | null) => resolve(err))
    })
    expect(error?.message).toMatch(/public/)
  })

  it('envía con el idioma del usuario y borra suscripciones muertas (410)', async () => {
    const u1 = insertUser('ana', 'es')
    const u2 = insertUser('bob', 'en')
    insertSub(u1, 'https://push.example.com/ana')
    insertSub(u2, 'https://push.example.com/bob')
    const enviados: Array<Record<string, any>> = []
    _setSendFn(async (sub, payload) => {
      if (sub.endpoint.includes('bob')) {
        const err = new Error('Gone') as Error & { statusCode: number }
        err.statusCode = 410
        throw err
      }
      enviados.push({ sub, payload: JSON.parse(payload) })
    })
    configura()
    const res = await notifyUsers(db, [u1, u2], 'tedee_offline', { nombre: 'Portal' }, { severity: 'critical' })
    expect(res.enviados).toBe(1)
    expect(res.borrados).toBe(1)
    expect(enviados[0].payload.title).toBe('Cerradura offline')
    expect(enviados[0].payload.body).toContain('Portal')
    expect(db.prepare('SELECT * FROM push_subscriptions').all()).toHaveLength(1)
  })

  it('compone la salida anticipada en español e inglés (#356)', async () => {
    const es = insertUser('ana', 'es')
    const en = insertUser('bob', 'en')
    insertSub(es, 'https://push.example.com/es')
    insertSub(en, 'https://push.example.com/en')
    const enviados: Array<Record<string, any>> = []
    _setSendFn(async (sub, payload) => {
      enviados.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) })
    })
    configura()

    const res = await notifyUsers(db, [es, en], 'reserva_acortada', {
      propiedad: 'El 47',
      huesped: 'Test Guest',
      checkout_anterior: '2026-11-10',
      checkout: '2026-11-08',
    }, { severity: 'high', url: '/reservas?reserva=r-short' })

    expect(res.enviados).toBe(2)
    expect(enviados).toEqual([
      {
        endpoint: 'https://push.example.com/es',
        payload: expect.objectContaining({
          title: 'Salida anticipada',
          body: 'El 47: «Test Guest» sale antes: 2026-11-10 → 2026-11-08',
          url: '/reservas?reserva=r-short',
        }),
      },
      {
        endpoint: 'https://push.example.com/en',
        payload: expect.objectContaining({
          title: 'Early checkout',
          body: 'El 47: “Test Guest” leaves earlier: 2026-11-10 → 2026-11-08',
          url: '/reservas?reserva=r-short',
        }),
      },
    ])
  })

  it('respeta preferencias: tipo desactivado = omitido', async () => {
    const u1 = insertUser('ana')
    insertSub(u1)
    db.prepare(
      'INSERT INTO notification_preferences (user_id, tipo, enabled, min_severity, updated_at) VALUES (?, ?, 0, ?, ?)'
    ).run(u1, 'checkin_hoy', 'normal', Date.now())
    configura()
    _setSendFn(async () => {
      throw new Error('no debería enviarse')
    })
    const res = await notifyUsers(db, [u1], 'checkin_hoy', { propiedad: 'X', resumen: 'Y' })
    expect(res.omitidos).toBe(1)
    expect(res.enviados).toBe(0)
  })

  it('quiet hours: pospone no-críticas y el flush consolida al salir', async () => {
    const u1 = insertUser('ana')
    insertSub(u1)
    const hora = Number(
      new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Europe/Madrid' }).format(new Date())
    )
    db.prepare(
      'INSERT INTO notification_quiet_hours (user_id, quiet_start, quiet_end, tz, updated_at) VALUES (?, ?, ?, ?, ?)'
    ).run(u1, hora, (hora + 2) % 24, 'Europe/Madrid', Date.now())
    configura()

    const res = await notifyUsers(db, [u1], 'limpieza_pendiente', { propiedad: 'X', fecha: '2026-08-01' }, { severity: 'high' })
    expect(res.pospuestos).toBe(1)
    // Las críticas (tedee_offline) NO se posponen
    const crit = await notifyUsers(db, [u1], 'tedee_offline', { nombre: 'P' }, { severity: 'critical' })
    expect(crit.pospuestos).toBe(0)

    await flushNotificationQueue(db)
    expect(db.prepare('SELECT * FROM notification_queue').all()).toHaveLength(1) // sigue en ventana
    db.prepare('DELETE FROM notification_quiet_hours').run()
    const enviados: Array<Record<string, any>> = []
    _setSendFn(async (sub, payload) => {
      enviados.push(JSON.parse(payload))
    })
    await flushNotificationQueue(db)
    expect(db.prepare('SELECT * FROM notification_queue').all()).toHaveLength(0)
    expect(enviados).toHaveLength(1)
    expect(enviados[0].title).toBe('Actividad en Keynest')
  })

  it('en demo no envía aunque haya suscripción', async () => {
    const u1 = insertUser('ana')
    insertSub(u1)
    configura()
    _setSendFn(async () => {
      throw new Error('no debería enviarse en demo')
    })
    const res = await notifyUsers(db, [u1], 'checkin_hoy', { propiedad: 'X', resumen: 'Y' }, { demo: true })
    expect(res.enviados).toBe(0)
    expect(res.omitidos).toBe(1)
  })

  it('sin VAPID configurado omite el envío real', async () => {
    const u1 = insertUser('ana')
    insertSub(u1)
    const res = await notifyUsers(db, [u1], 'tedee_offline', { nombre: 'P' }, { severity: 'critical' })
    expect(res.enviados).toBe(0)
    expect(res.omitidos).toBe(1)
  })
})

describe('alertas: check-in / check-out', () => {
  it('avisa de las entradas y salidas de hoy con inmueble y resumen', () => {
    const hoy = hoyLocal()
    const p = insertProperty('Ruzafa')
    insertReservation(p, { checkin: hoy, checkout: '2099-01-10', summary: 'Airbnb (HMK3)' })
    insertReservation(p, { checkin: '2026-07-28', checkout: hoy, summary: 'Booking (9912)' })
    insertReservation(p, { checkin: '2099-01-01', checkout: '2099-01-05', summary: 'Futura' })
    const { llamadas, notifyFn } = captura()
    const n = checkReservasHoy(db, notifyFn)
    expect(n).toBe(2)
    const tipos = llamadas.map((l) => l.tipo)
    expect(tipos).toContain('checkin_hoy')
    expect(tipos).toContain('checkout_hoy')
    expect(llamadas.find((l) => l.tipo === 'checkin_hoy')!.datos).toEqual({ propiedad: 'Ruzafa', resumen: 'Airbnb (HMK3)' })
    expect(llamadas.find((l) => l.tipo === 'checkout_hoy')!.datos.resumen).toBe('Booking (9912)')
    expect(llamadas.every((l) => l.opciones.url.startsWith('/reservas?reserva='))).toBe(true)
  })
})

describe('alertas: reservas nuevas', () => {
  it('hasta 3 avisa individualmente; más de 3 agrupa en UN aviso', () => {
    const { llamadas, notifyFn } = captura()
    notifyReservasNuevas(db, 'Carmen', [
      { summary: 'A', checkin: '2026-08-10', checkout: '2026-08-12' },
      { summary: 'B', checkin: '2026-08-15', checkout: '2026-08-18' },
    ], notifyFn)
    expect(llamadas).toHaveLength(2)
    expect(llamadas[0].tipo).toBe('reserva_nueva')
    expect(llamadas[0].datos.tiempo).toBe('2026-08-10 → 2026-08-12')

    llamadas.length = 0
    notifyReservasNuevas(db, 'Carmen', Array.from({ length: 6 }, (_, i) => ({ summary: `R${i}`, checkin: '2026-09-01', checkout: '2026-09-03' })), notifyFn)
    expect(llamadas).toHaveLength(1)
    expect(llamadas[0].tipo).toBe('reservas_nuevas')
    expect(llamadas[0].datos.total).toBe(6)
  })

  it('sin items no avisa', () => {
    const { llamadas, notifyFn } = captura()
    notifyReservasNuevas(db, 'Carmen', [], notifyFn)
    expect(llamadas).toHaveLength(0)
  })

  it('enriquece con tiempo + personas + importe cuando la reserva tiene CSV', () => {
    // La reserva ya está en BD con amount/guest_name (importada del CSV antes
    // o por un sync posterior); el item del iCal solo trae fechas/summary.
    const p = insertProperty('Ruzafa')
    const code = 'HMK3XYZ'
    db.prepare(
      `INSERT INTO reservations (id, property_id, uid, checkin, checkout, summary, confirmation_code, amount, guest_name, created_at)
       VALUES (?, ?, ?, '2026-08-10', '2026-08-12', 'A', ?, 450, 'María', ?)`
    ).run(crypto.randomUUID(), p, 'ical-uid-1', code, Date.now())
    const { llamadas, notifyFn } = captura()
    notifyReservasNuevas(db, 'Ruzafa', [{ summary: 'A', checkin: '2026-08-10', checkout: '2026-08-12', confirmation_code: code }], notifyFn)
    expect(llamadas[0].datos).toMatchObject({
      tiempo: '2026-08-10 → 2026-08-12',
      importe: 450,
      huesped: 'María',
    })
  })

  it('sin importe/personas en BD no inventa campos', () => {
    const p = insertProperty('Ruzafa')
    const code = 'HMK3NO'
    db.prepare(
      `INSERT INTO reservations (id, property_id, uid, checkin, checkout, summary, confirmation_code, amount, created_at)
       VALUES (?, ?, ?, '2026-08-10', '2026-08-12', 'A', ?, 0, ?)`
    ).run(crypto.randomUUID(), p, 'ical-uid-2', code, Date.now())
    const { llamadas, notifyFn } = captura()
    notifyReservasNuevas(db, 'Ruzafa', [{ summary: 'A', checkin: '2026-08-10', checkout: '2026-08-12', confirmation_code: code }], notifyFn)
    expect(llamadas[0].datos).toEqual({
      propiedad: 'Ruzafa',
      resumen: 'A',
      tiempo: '2026-08-10 → 2026-08-12',
    })
  })
})

describe('alertas: salida anticipada', () => {
  it('avisa con la salida anterior y la nueva, severidad alta y enlace directo (#356)', () => {
    const { llamadas, notifyFn } = captura()

    notifyReservasAcortadas(db, [{
      reservationId: 'r-short',
      propertyName: 'El 47',
      summary: 'Airbnb (HMSHORT)',
      checkin: '2026-10-31',
      previousCheckout: '2026-11-10',
      checkout: '2026-11-08',
      guestName: 'Test Guest',
      confirmationCode: 'HMSHORT',
      amount: 661.75,
    }], notifyFn)

    expect(llamadas).toEqual([{
      tipo: 'reserva_acortada',
      datos: {
        propiedad: 'El 47',
        resumen: 'Airbnb (HMSHORT)',
        huesped: 'Test Guest',
        codigo: 'HMSHORT',
        checkin: '2026-10-31',
        checkout_anterior: '2026-11-10',
        checkout: '2026-11-08',
        importe: 661.75,
      },
      opciones: { severity: 'high', url: '/reservas?reserva=r-short' },
    }])
  })
})

describe('alertas: transacción abonada (24h post check-in)', () => {
  function ayerLocal() {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(Date.now() - 24 * 3600 * 1000)
  }

  function capturaUsers() {
    const llamadas: Array<Record<string, any>> = []
    return { llamadas, notifyUsersFn: (db: any, userIds: string[], tipo: string, datos: any, opciones: any) => llamadas.push({ userIds, tipo, datos, opciones }) }
  }

  function insertReservaConImporte(propertyId: string, { amount, guestName = null, uid = crypto.randomUUID() }: { amount: number; guestName?: string | null; uid?: string } = { amount: 0 }) {
    const ayer = ayerLocal()
    const manana = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(Date.now() + 24 * 3600 * 1000)
    const id = crypto.randomUUID()
    db.prepare(
      `INSERT INTO reservations (id, property_id, uid, checkin, checkout, summary, confirmation_code, amount, guest_name, created_at)
       VALUES (?, ?, ?, ?, ?, 'A', 'TX1', ?, ?, ?)`
    ).run(id, propertyId, uid, ayer, manana, amount, guestName, Date.now())
    return id
  }

  it('avisa SOLO al dueño del inmueble, y no se repite', () => {
    const dueno = insertUser('nacho')
    const otro = insertUser('qiuyuan')
    const p = insertProperty('Ruzafa', dueno)
    const id = insertReservaConImporte(p, { amount: 450, guestName: 'María' })
    const { llamadas, notifyUsersFn } = capturaUsers()
    const n1 = checkTransacciones(db, notifyUsersFn)
    expect(n1).toBe(1)
    expect(llamadas[0].userIds).toEqual([dueno])
    expect(llamadas[0].tipo).toBe('transaccion')
    expect(llamadas[0].datos).toMatchObject({ propiedad: 'Ruzafa', importe: 450, huesped: 'María' })
    expect(llamadas[0].opciones.url).toBe(`/reservas?reserva=${id}`)

    llamadas.length = 0
    const n2 = checkTransacciones(db, notifyUsersFn)
    expect(n2).toBe(0) // dedupe: no se vuelve a avisar
    expect(llamadas).toHaveLength(0)
  })

  it('no avisa a dueños de OTROS inmuebles (solo el suyo)', () => {
    const dueno = insertUser('nacho')
    const otro = insertUser('qiuyuan')
    const pDueno = insertProperty('Ruzafa', dueno)
    const pOtro = insertProperty('Entrepinos', otro)
    insertReservaConImporte(pDueno, { amount: 450 })
    insertReservaConImporte(pOtro, { amount: 900, uid: 'tx-uid-otro' })
    const { llamadas, notifyUsersFn } = capturaUsers()
    const n = checkTransacciones(db, notifyUsersFn)
    expect(n).toBe(2)
    const porDueno = Object.fromEntries(llamadas.map((l) => [l.userIds[0], l.datos.importe]))
    expect(porDueno).toEqual({ [dueno]: 450, [otro]: 900 })
  })

  it('inmueble SIN dueño asignado no avisa a nadie', () => {
    insertUser('nacho')
    const p = insertProperty('Ruzafa') // owner_id = null
    insertReservaConImporte(p, { amount: 450 })
    const { llamadas, notifyUsersFn } = capturaUsers()
    const n = checkTransacciones(db, notifyUsersFn)
    expect(n).toBe(0)
    expect(llamadas).toHaveLength(0)
  })

  it('no avisa sin importe (amount=0) ni de otras fechas', () => {
    const dueno = insertUser('nacho')
    const p = insertProperty('Ruzafa', dueno)
    const ayer = ayerLocal()
    const hoy = hoyLocal()
    db.prepare(
      `INSERT INTO reservations (id, property_id, uid, checkin, checkout, summary, amount, created_at)
       VALUES (?, ?, ?, ?, ?, 'SinImporte', 0, ?)`
    ).run(crypto.randomUUID(), p, 'tx-uid-2', ayer, ayer, Date.now())
    db.prepare(
      `INSERT INTO reservations (id, property_id, uid, checkin, checkout, summary, amount, created_at)
       VALUES (?, ?, ?, ?, ?, 'DeHoy', 900, ?)`
    ).run(crypto.randomUUID(), p, 'tx-uid-3', hoy, hoy, Date.now())
    const { llamadas, notifyUsersFn } = capturaUsers()
    const n = checkTransacciones(db, notifyUsersFn)
    expect(n).toBe(0)
    expect(llamadas).toHaveLength(0)
  })
})

describe('alertas: Tedee', () => {
  const lockOn = { id: 1, name: 'Portal', propertyId: 'p1', battery: 85, online: true }
  const lockOff = { ...lockOn, online: false }

  it('offline a los 3 ticks (crítica), sin reenvíos, y avisa al recuperar', async () => {
    const { llamadas, notifyFn } = captura()
    let locks = [lockOff]
    const checker = createTedeeChecker({ db, notifyFn, locksFn: async () => locks })
    await checker.check()
    await checker.check()
    expect(llamadas).toHaveLength(0) // anti-rebote
    await checker.check()
    expect(llamadas.map((l) => l.tipo)).toEqual(['tedee_offline'])
    expect(llamadas[0].opciones.severity).toBe('critical')
    await checker.check()
    expect(llamadas).toHaveLength(1) // no reenvía
    locks = [lockOn]
    await checker.check()
    expect(llamadas.map((l) => l.tipo)).toEqual(['tedee_offline', 'tedee_ok'])
  })

  it('batería ≤20% avisa una vez y se rearma >30%', async () => {
    const { llamadas, notifyFn } = captura()
    let locks = [{ ...lockOn, battery: 15 }]
    const checker = createTedeeChecker({ db, notifyFn, locksFn: async () => locks })
    await checker.check()
    expect(llamadas.map((l) => l.tipo)).toEqual(['tedee_bateria'])
    expect(llamadas[0].datos).toEqual({ nombre: 'Portal', nivel: 15 })
    expect(llamadas[0].opciones.severity).toBe('high')
    await checker.check()
    expect(llamadas).toHaveLength(1)
    locks = [{ ...lockOn, battery: 50 }]
    await checker.check()
    locks = [{ ...lockOn, battery: 18 }]
    await checker.check()
    expect(llamadas).toHaveLength(2) // rearmado: vuelve a avisar
  })

  it('error del bridge cuenta tick offline SOLO para cerraduras ya vistas', async () => {
    const { llamadas, notifyFn } = captura()
    let modo = 'error'
    const checker = createTedeeChecker({
      db,
      notifyFn,
      locksFn: async () => {
        if (modo === 'error') throw new Error('http-500')
        return [lockOn]
      },
    })
    // Sin fetch bueno previo: errores seguidos NO alertan (arranque sin datos)
    await checker.check()
    await checker.check()
    await checker.check()
    await checker.check()
    expect(llamadas).toHaveLength(0)
    // Tras ver la cerradura, 3 errores seguidos = offline
    modo = 'ok'
    await checker.check()
    modo = 'error'
    await checker.check()
    await checker.check()
    expect(llamadas).toHaveLength(0)
    await checker.check()
    expect(llamadas.map((l) => l.tipo)).toEqual(['tedee_offline'])
  })

  it('batería de keypad ≤20% avisa una vez, rearma >30% y enlaza a la cerradura (#279)', async () => {
    const { llamadas, notifyFn } = captura()
    let keypad = { name: 'ag47-pad', battery: 8 }
    const checker = createTedeeChecker({
      db,
      notifyFn,
      locksFn: async () => [{ ...lockOn, battery: 80, keypad }],
    })
    await checker.check()
    expect(llamadas.map((l) => l.tipo)).toEqual(['tedee_keypad_bateria'])
    expect(llamadas[0].datos).toEqual({ nombre: 'ag47-pad', nivel: 8 })
    expect(llamadas[0].opciones.severity).toBe('high')
    expect(llamadas[0].opciones.url).toBe('/tedee?lock=1') // id real (antes lock=undefined)
    await checker.check()
    expect(llamadas).toHaveLength(1)
    keypad = { name: 'ag47-pad', battery: 40 }
    await checker.check()
    expect(llamadas).toHaveLength(1) // rearmado en silencio
    keypad = { name: 'ag47-pad', battery: 5 }
    await checker.check()
    expect(llamadas).toHaveLength(2) // vuelve a avisar tras el rearme
  })

  it('cerradura sin inmueble asignado no notifica (#277)', async () => {
    const { llamadas, notifyFn } = captura()
    const checker = createTedeeChecker({
      db,
      notifyFn,
      locksFn: async () => [{ id: 7, name: 'Sobrante', propertyId: '', battery: 10, online: false }],
    })
    await checker.check()
    await checker.check()
    await checker.check()
    expect(llamadas).toHaveLength(0) // ni offline ni batería: no está asignada
  })

  it('sin configurar Tedee no hace nada', async () => {
    const { llamadas, notifyFn } = captura()
    const checker = createTedeeChecker({
      db,
      notifyFn,
      locksFn: async () => {
        throw new Error('not-configured')
      },
    })
    await checker.check()
    expect(llamadas).toHaveLength(0)
  })
})

describe('alertas: limpiezas pendientes', () => {
  it('avisa de las pendientes con fecha ≤ hoy, UNA vez por día', () => {
    const p = insertProperty('Marina')
    const hoy = hoyLocal()
    db.prepare(
      "INSERT INTO cleanings (id, property_id, date, status, created_at) VALUES (?, ?, ?, 'pendiente', ?)"
    ).run('c1', p, '2026-07-30', Date.now())
    db.prepare(
      "INSERT INTO cleanings (id, property_id, date, status, created_at) VALUES (?, ?, ?, 'pendiente', ?)"
    ).run('c2', p, hoy, Date.now())
    db.prepare(
      "INSERT INTO cleanings (id, property_id, date, status, created_at) VALUES (?, ?, ?, 'completada', ?)"
    ).run('c3', p, '2026-07-29', Date.now())
    db.prepare(
      "INSERT INTO cleanings (id, property_id, date, status, created_at) VALUES (?, ?, ?, 'pendiente', ?)"
    ).run('c4', p, '2099-01-01', Date.now())
    const { llamadas, notifyFn } = captura()
    const n = checkLimpiezas(db, notifyFn)
    expect(n).toBe(2) // c1 (pasada) y c2 (hoy); c3 completada y c4 futura no
    expect(llamadas.every((l) => l.tipo === 'limpieza_pendiente' && l.opciones.severity === 'high')).toBe(true)
    expect(llamadas.map((l) => l.datos.propiedad)).toEqual(['Marina', 'Marina'])
    // Segunda pasada el mismo día: dedupe por kv, 0 avisos nuevos
    llamadas.length = 0
    const n2 = checkLimpiezas(db, notifyFn)
    expect(n2).toBe(0)
    expect(llamadas).toHaveLength(0)
  })
})

describe('sync iCal → reservas nuevas', () => {
  it('detecta uids nuevos tras sync OK previo; NUNCA en el primer sync', async () => {
    const { syncAll } = await import('../src/sync.js')
    const ical = await import('../src/ical.js')

    const p = insertProperty('Benimaclet')
    db.prepare("UPDATE properties SET ical_url = 'https://x' WHERE id = ?").run(p)

    const news: any[] = []
    const onNews = (prop: string, its: any[]): void => {
      for (const i of its) news.push({ prop, ...i })
    }

    // Primer sync (sin OK previo): NO avisa aunque todo sea "nuevo"
    (ical.icsToReservations as any).mockReturnValue([
      { uid: 'a@airbnb.com', checkin: '2026-08-10', checkout: '2026-08-12', summary: 'A', confirmation_code: '', phone_last4: '' },
    ])
    await syncAll(db, { onNews });
    expect(news).toHaveLength(0);

    // Segundo sync con una reserva NUEVA: avisa solo de la nueva
    (ical.icsToReservations as any).mockReturnValue([
      { uid: 'a@airbnb.com', checkin: '2026-08-10', checkout: '2026-08-12', summary: 'A', confirmation_code: '', phone_last4: '' },
      { uid: 'b@airbnb.com', checkin: '2026-09-01', checkout: '2026-09-03', summary: 'B', confirmation_code: '', phone_last4: '' },
    ])
    await syncAll(db, { onNews })
    expect(news).toHaveLength(1)
    expect(news[0].uid).toBe('b@airbnb.com')
    expect(news[0].prop).toBe('Benimaclet')

    // Tercer sync sin cambios: no avisa
    await syncAll(db, { onNews })
    expect(news).toHaveLength(1)
  })
})
