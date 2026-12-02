import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshotAirbnb } from '../src/airbnb-snapshot.js';

let dir: string | undefined;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('snapshotAirbnb', () => {
  it('devuelve null si no hay snapshot o le falta la fecha de extracción', () => {
    dir = mkdtempSync(join(tmpdir(), 'keynest-snap-'));
    expect(snapshotAirbnb(dir)).toBeNull();
    writeFileSync(join(dir, 'airbnb_reservas.json'), JSON.stringify({ total: 0, reservas: [] }));
    expect(snapshotAirbnb(dir)).toBeNull();
  });

  it('recoge los códigos y exige sesión viva con extracción correcta para ser fiable', () => {
    dir = mkdtempSync(join(tmpdir(), 'keynest-snap-'));
    writeFileSync(join(dir, 'airbnb_reservas.json'), JSON.stringify({
      extraido: '2026-12-02T15:01:08.950739+00:00',
      reservas: [{ confirmation_code: 'HMA' }, { confirmation_code: 'HMB' }, { confirmation_code: '' }],
    }));
    expect(snapshotAirbnb(dir)).toMatchObject({ fiable: false });

    writeFileSync(join(dir, 'airbnb_sesion.json'), JSON.stringify({ viva: true, extraccion_ok: false }));
    expect(snapshotAirbnb(dir)).toMatchObject({ fiable: false });

    writeFileSync(join(dir, 'airbnb_sesion.json'), JSON.stringify({ viva: true, extraccion_ok: true }));
    const snap = snapshotAirbnb(dir)!;
    expect(snap.fiable).toBe(true);
    expect([...snap.codes]).toEqual(['HMA', 'HMB']);
    expect(snap.extraidoMs).toBe(Date.parse('2026-12-02T15:01:08.950739+00:00'));

    writeFileSync(join(dir, 'airbnb_sesion.json'), JSON.stringify({ viva: false }));
    expect(snapshotAirbnb(dir)).toMatchObject({ fiable: false });
  });
});
