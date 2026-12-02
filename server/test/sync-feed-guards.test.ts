import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import type { DB } from '../src/db.js';

vi.mock('../src/ical.js', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, any>;
  return { ...actual, fetchIcs: vi.fn() };
});
import { fetchIcs } from '../src/ical.js';
import { syncAll } from '../src/sync.js';

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const daysFrom = (n: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d;
};
const icsDT = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, '');

function feedWith(events: string[]) {
  return `BEGIN:VCALENDAR
VERSION:2.0
${events.join('\n')}
END:VCALENDAR`;
}

describe('syncAll - guardas de feed iCal no fiable (#373)', () => {
  let dir: string, db: DB, datos: string;
  const dataDirPrevio = process.env.AIRBNB_DATA_DIR;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'keynest-sync-guardas-'));
    datos = mkdtempSync(join(tmpdir(), 'keynest-airbnb-snap-'));
    process.env.AIRBNB_DATA_DIR = datos;
    db = openDb(dir);
    db.prepare("INSERT INTO properties (id, slug, name, ical_url, created_at) VALUES ('p1','p1','Casa','http://feed.test/ical.ics',0)").run();
  });

  afterAll(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(datos, { recursive: true, force: true });
    if (dataDirPrevio === undefined) delete process.env.AIRBNB_DATA_DIR;
    else process.env.AIRBNB_DATA_DIR = dataDirPrevio;
  });

  // Estado limpio: BD, kv y directorio de datos del scraper. Un snapshot de
  // otro test vetaria cancelaciones que aqui queremos ver.
  const limpia = () => {
    for (const t of ['reservation_payments', 'cleanings', 'reservations', 'audit_log']) db.prepare(`DELETE FROM ${t}`).run();
    db.prepare('DELETE FROM kv').run();
    for (const f of ['airbnb_reservas.json', 'airbnb_sesion.json']) rmSync(join(datos, f), { force: true });
  };

  const insertaReserva = (code = 'HMGUARDA') => {
    db.prepare(
      `INSERT INTO reservations (id, property_id, uid, checkin, checkout, summary, confirmation_code,
        guest_name, amount, airbnb_status, airbnb_sync_state, created_at)
       VALUES ('r-guarda','p1','guarda@airbnb.com',?,?,'Reserved',?,'Huesped',942.44,'upcoming','matched',0)`,
    ).run(ymd(daysFrom(20)), ymd(daysFrom(30)), code);
  };

  const escribeSnapshot = (codes: string[], opts: { extraido?: string; viva?: boolean; extraccionOk?: boolean } = {}) => {
    const extraido = opts.extraido ?? new Date().toISOString();
    writeFileSync(
      join(datos, 'airbnb_reservas.json'),
      JSON.stringify({
        extraido,
        total: codes.length,
        reservas: codes.map((c) => ({ confirmation_code: c, status: 'upcoming', cancellation_status: 'NOT_REQUESTED' })),
      }),
    );
    writeFileSync(
      join(datos, 'airbnb_sesion.json'),
      JSON.stringify({ viva: opts.viva ?? true, extraccion_ok: opts.extraccionOk ?? true, detalle: 'ok' }),
    );
  };

  const estadoSync = () => JSON.parse((db.prepare("SELECT value FROM kv WHERE key = 'sync_p1'").get() as { value: string }).value);
  const existeReserva = () => (db.prepare("SELECT COUNT(*) n FROM reservations WHERE uid = 'guarda@airbnb.com'").get() as { n: number }).n;

  it('un feed vacío no borra en la primera pasada y sí cuando se repite', async () => {
    limpia();
    insertaReserva();
    (fetchIcs as any).mockResolvedValue(feedWith([]));

    await syncAll(db);
    expect(existeReserva()).toBe(1);
    expect(estadoSync().ok).toBe(false);
    expect(estadoSync().error).toContain('feed vacío');

    await syncAll(db);
    expect(existeReserva()).toBe(0);
  });

  it('una respuesta que no es un calendario no borra nada ni marca el feed como válido', async () => {
    limpia();
    insertaReserva();
    (fetchIcs as any).mockResolvedValue('<html><body>blocked</body></html>');

    await syncAll(db);
    await syncAll(db);
    await syncAll(db);

    expect(existeReserva()).toBe(1);
    expect(estadoSync().ok).toBe(false);
    expect(estadoSync().error).toContain('calendario');
  });

  it('no cancela una reserva que sigue viva en el snapshot fiable del scraper', async () => {
    limpia();
    insertaReserva();
    escribeSnapshot(['HMGUARDA']);
    const onCancelled = vi.fn();
    (fetchIcs as any).mockResolvedValue(feedWith([]));

    await syncAll(db, { onCancelled });
    await syncAll(db, { onCancelled });
    await syncAll(db, { onCancelled });

    expect(existeReserva()).toBe(1);
    expect(onCancelled).not.toHaveBeenCalled();
  });

  it('una extracción no fiable del scraper no veta la cancelación', async () => {
    limpia();
    insertaReserva();
    escribeSnapshot(['HMGUARDA'], { extraccionOk: false });
    (fetchIcs as any).mockResolvedValue(feedWith([]));

    await syncAll(db);
    await syncAll(db);

    expect(existeReserva()).toBe(0);
  });

  it('un tombstone deja de bloquear si un snapshot posterior sigue listando el código', async () => {
    limpia();
    insertaReserva();
    (fetchIcs as any).mockResolvedValue(feedWith([]));
    await syncAll(db);
    await syncAll(db);
    expect(existeReserva()).toBe(0);

    // El scraper vuelve a extraer DESPUÉS del tombstone y el código sigue vivo:
    // la cancelación fue falsa y el feed debe poder recrear la reserva.
    escribeSnapshot(['HMGUARDA'], { extraido: new Date(Date.now() + 2000).toISOString() });
    (fetchIcs as any).mockResolvedValue(feedWith([
      'BEGIN:VEVENT',
      `DTSTART;VALUE=DATE:${icsDT(daysFrom(20))}`,
      `DTEND;VALUE=DATE:${icsDT(daysFrom(30))}`,
      'UID:guarda@airbnb.com',
      'SUMMARY:Reserved',
      'DESCRIPTION:Reservation URL: https://www.airbnb.com/hosting/reservations/details/HMGUARDA',
      'END:VEVENT',
    ]));
    await syncAll(db);

    expect(existeReserva()).toBe(1);
  });
});
