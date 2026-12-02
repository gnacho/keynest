// airbnb-snapshot.ts - lectura del ultimo volcado del scraper de Airbnb.
//
// El scraper escribe dos JSON en AIRBNB_DATA_DIR (defecto /opt/airbnb-scraper/data):
//   - airbnb_reservas.json: reservas extraidas + fecha de extraccion (`extraido`)
//   - airbnb_sesion.json: {viva, extraccion_ok, detalle}
//
// El sync de iCal usa este snapshot como segunda fuente: una reserva que
// desaparece del feed iCal pero sigue en una extraccion fiable del scraper NO
// se cancela (#373). Vive en su propio modulo para que `sync.ts` pueda leerlo
// sin arrastrar push/alerts y para poder testearlo con un directorio temporal.
import fs from 'node:fs';
import path from 'node:path';

const DEF_DIR = '/opt/airbnb-scraper/data';

export function airbnbDataDir(): string {
  return process.env.AIRBNB_DATA_DIR || DEF_DIR;
}

export function leerJSON(ruta: string): any {
  try {
    return JSON.parse(fs.readFileSync(ruta, 'utf-8'));
  } catch {
    return null;
  }
}

export type SnapshotAirbnb = {
  /** Momento de la extraccion (ms). */
  extraidoMs: number;
  /** Códigos de confirmación presentes en el volcado. */
  codes: Set<string>;
  /** Solo una extracción con sesión viva y sin fallos puede vetar cambios. */
  fiable: boolean;
};

/** Snapshot del scraper, o null si no hay volcado utilizable. */
export function snapshotAirbnb(dir = airbnbDataDir()): SnapshotAirbnb | null {
  const reservas = leerJSON(path.join(dir, 'airbnb_reservas.json'));
  const sesion = leerJSON(path.join(dir, 'airbnb_sesion.json'));
  const extraidoMs = Date.parse(reservas?.extraido || '');
  if (!Array.isArray(reservas?.reservas) || !Number.isFinite(extraidoMs)) return null;
  const codes = new Set<string>();
  for (const r of reservas.reservas) {
    const code = typeof r?.confirmation_code === 'string' ? r.confirmation_code.trim() : '';
    if (code) codes.add(code);
  }
  return { extraidoMs, codes, fiable: sesion?.viva === true && sesion?.extraccion_ok !== false };
}
