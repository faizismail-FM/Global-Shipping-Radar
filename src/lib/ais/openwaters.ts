import type { Vessel } from '@/types';
import type { LiveAISSource } from './types';
import { cleanAisDestination, decodeAisEta, flagFromMmsi, statusFromNav, vesselTypeFromAis } from './codes';
import { PORTS } from '@/data/ports';
import { normalizeLongitude } from '@/lib/geo';
import { viewportStore } from '@/lib/map/viewport';

/**
 * Open Waters AIS (global, terrestrial + volunteer network).
 * REST snapshot API: https://ais.openwaters.io/v1/vessels
 * Anonymous tier: 120 req/min per IP, no token required.
 * https://openwaters.io/api/ais/
 */
const BASE = 'https://ais.openwaters.io/v1';
const MAX_SPAN_LNG = 10;
const MAX_SPAN_LAT = 10;
const DEFAULT_BOUNDS: [number, number, number, number] = [-6, 48, 10, 56];

const LOCODE_TO_NAME = new Map(PORTS.map((p) => [p.locode, p.name]));
const NAME_TO_NAME = new Map(PORTS.map((p) => [p.name.toUpperCase(), p.name]));
const resolveDestination = (key: string) => LOCODE_TO_NAME.get(key) ?? NAME_TO_NAME.get(key) ?? null;

interface OpenWatersVessel {
  mmsi: number;
  imo?: number;
  name?: string;
  callSign?: string;
  shipType?: number;
  lat: number;
  lon: number;
  sog: number;
  cog: number;
  heading?: number;
  navStatus?: number;
  destination?: string;
  eta?: string | { month: number; day: number; hour: number; minute: number };
  length?: number;
  width?: number;
  lastSeen?: string;
}

export class OpenWatersAISSource implements LiveAISSource {
  readonly id = 'openwaters';
  readonly name = 'Open Waters AIS (global)';
  readonly attribution = 'AIS data via Open Waters';
  readonly attributionUrl = 'https://openwaters.io';
  readonly coverage = {
    bounds: [-180, -85, 180, 85] as [number, number, number, number],
    label: 'Global · vessels in the current map view',
  };
  readonly pollIntervalMs = 30_000;
  readonly viewportSensitive = true;
  lastFetchDetail?: string;

  private requestBounds(): [number, number, number, number] {
    const { bounds } = viewportStore.getState();
    if (!bounds) return DEFAULT_BOUNDS;
    let [w, s, e, n] = bounds;
    const cx = (w + e) / 2;
    const cy = (s + n) / 2;
    if (e - w > MAX_SPAN_LNG) { w = cx - MAX_SPAN_LNG / 2; e = cx + MAX_SPAN_LNG / 2; }
    if (n - s > MAX_SPAN_LAT) { s = cy - MAX_SPAN_LAT / 2; n = cy + MAX_SPAN_LAT / 2; }
    return [Math.max(-180, w), Math.max(-85, s), Math.min(180, e), Math.min(85, n)];
  }

  async fetchVessels(signal?: AbortSignal): Promise<Vessel[]> {
    const [w, s, e, n] = this.requestBounds();
    const bbox = `${s.toFixed(2)},${w.toFixed(2)},${n.toFixed(2)},${e.toFixed(2)}`;
    const area = `bbox ${w.toFixed(1)},${s.toFixed(1)} → ${e.toFixed(1)},${n.toFixed(1)}`;
    this.lastFetchDetail = `${area} · request failed before a response`;
    const started = performance.now();

    const res = await fetch(`${BASE}/vessels?bbox=${bbox}&max_age=15m`, {
      signal,
      headers: { accept: 'application/json' },
    });
    const fetchMs = Math.round(performance.now() - started);

    if (!res.ok) {
      throw new Error(`Open Waters responded ${res.status}`);
    }

    const body = (await res.json()) as { vessels?: OpenWatersVessel[] };
    const raw = body.vessels ?? [];
    const now = Date.now();
    const vessels: Vessel[] = [];

    for (const v of raw) {
      if (!Number.isFinite(v.lat) || !Number.isFinite(v.lon) || Math.abs(v.lat) > 90) continue;
      const sog = v.sog >= 102.3 ? 0 : v.sog;
      const heading = v.heading !== undefined && v.heading >= 0 && v.heading < 360
        ? v.heading
        : v.cog >= 0 && v.cog < 360 ? v.cog : 0;
      const status = statusFromNav(v.navStatus ?? 15, sog);
      const destination = cleanAisDestination(v.destination, resolveDestination);
      const { flag, flagCode } = flagFromMmsi(v.mmsi);
      const eta = v.eta ? decodeAisEta(this.packEta(v.eta), now) : undefined;

      vessels.push({
        id: `ow-${v.mmsi}`,
        name: (v.name || `MMSI ${v.mmsi}`).replace(/@+$/g, '').trim() || `MMSI ${v.mmsi}`,
        imo: v.imo ? String(v.imo) : '',
        mmsi: String(v.mmsi),
        type: v.shipType ? vesselTypeFromAis(v.shipType) : 'other',
        source: 'ais',
        flag,
        flagCode,
        callSign: v.callSign || undefined,
        latitude: v.lat,
        longitude: normalizeLongitude(v.lon),
        speed: Math.round(sog * 10) / 10,
        heading: Math.round(heading),
        status,
        destination,
        departurePort: '',
        arrivalPort: destination,
        eta: eta ?? '',
        vesselLength: v.length ?? 0,
        vesselWidth: v.width ?? 0,
        capacityTEU: 0,
        operator: '',
        route: [],
        lastUpdated: v.lastSeen ?? new Date(now).toISOString(),
        laneId: '',
        voyage: '',
        delayHours: 0,
        voyageDistanceNm: 0,
      });
    }

    this.lastFetchDetail = `${area} · ${fetchMs} ms · ${raw.length} raw → ${vessels.length} vessels`;
    return vessels;
  }

  private packEta(eta: OpenWatersVessel['eta']): number {
    if (!eta) return 0;
    if (typeof eta === 'string') {
      const d = new Date(eta);
      if (Number.isNaN(d.getTime())) return 0;
      return ((d.getUTCMonth() + 1) << 16) | (d.getUTCDate() << 11) | (d.getUTCHours() << 6) | d.getUTCMinutes();
    }
    return (eta.month << 16) | (eta.day << 11) | (eta.hour << 6) | eta.minute;
  }
}
