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
// Anonymous area cap is 100 sq deg; stay just under it so rounding never exceeds it.
const MAX_SPAN_LNG = 9.9;
const MAX_SPAN_LAT = 9.9;
export const DEFAULT_BOUNDS: [number, number, number, number] = [-3, 48, 6.9, 56];

const LOCODE_TO_NAME = new Map(PORTS.map((p) => [p.locode, p.name]));
const NAME_TO_NAME = new Map(PORTS.map((p) => [p.name.toUpperCase(), p.name]));
const resolveDestination = (key: string) => LOCODE_TO_NAME.get(key) ?? NAME_TO_NAME.get(key) ?? null;

/** Properties of one GeoJSON feature; unknown values are omitted by the API. */
interface OpenWatersProps {
  mmsi: number;
  imo?: number | string;
  name?: string;
  callsign?: string;
  type?: number;
  sog?: number;
  cog?: number;
  heading?: number;
  nav_status?: number;
  destination?: string;
  eta?: string | { month: number; day: number; hour: number; minute: number };
  length?: number;
  beam?: number;
  position_at?: string;
  seen?: string;
}

interface OpenWatersFeature {
  geometry: { coordinates: [number, number] } | null;
  properties: OpenWatersProps;
}

export class OpenWatersAISSource implements LiveAISSource {
  readonly id = 'openwaters';
  readonly name = 'Open Waters AIS (global)';
  readonly attribution = 'AIS data via Open Waters';
  readonly attributionUrl = 'https://openwaters.io/ais/';
  readonly coverage = {
    bounds: [-180, -85, 180, 85] as [number, number, number, number],
    label: 'Global · vessels in the current map view',
  };
  readonly pollIntervalMs = 30_000;
  readonly viewportSensitive = true;
  lastFetchDetail?: string;

  private retryAfter = 0;

  private requestBounds(): [number, number, number, number] {
  const { bounds } = viewportStore.getState();
  if (!bounds) return DEFAULT_BOUNDS;
  let [w, s, e, n] = bounds;
  const cx = normalizeLongitude((w + e) / 2);
  const halfW = (e - w) / 2;
  w = cx - halfW;
  e = cx + halfW;
  const cy = (s + n) / 2;
  if (e - w > MAX_SPAN_LNG) { w = cx - MAX_SPAN_LNG / 2; e = cx + MAX_SPAN_LNG / 2; }
  if (n - s > MAX_SPAN_LAT) { s = cy - MAX_SPAN_LAT / 2; n = cy + MAX_SPAN_LAT / 2; }
  return [Math.max(-180, w), Math.max(-85, s), Math.min(180, e), Math.min(85, n)];
}

async fetchVessels(signal?: AbortSignal): Promise<Vessel[]> {
  const [w, s, e, n] = this.requestBounds();
  const bbox = `${s.toFixed(2)},${w.toFixed(2)},${n.toFixed(2)},${e.toFixed(2)}`;
  const area = `bbox ${s.toFixed(1)},${w.toFixed(1)} → ${n.toFixed(1)},${e.toFixed(1)}`;
    this.lastFetchDetail = `${area} · request failed before a response`;
    const started = performance.now();

    const wait = Math.ceil((this.retryAfter - Date.now()) / 1000);
    if (wait > 0) throw new Error(`Open Waters rate limit · retrying in ${wait} s`);

    const res = await fetch(`${BASE}/vessels?bbox=${bbox}&max_age=30m&kind=vessel`, {
      signal,
      headers: { accept: 'application/json' },
    });
    const fetchMs = Math.round(performance.now() - started);

    if (res.status === 429) {
      this.retryAfter = Date.now() + (Number(res.headers.get('retry-after')) || 60) * 1000;
    }
    if (!res.ok) {
      throw new Error(`Open Waters responded ${res.status}`);
    }

    const body = (await res.json()) as { features?: OpenWatersFeature[] };
    const raw = body.features ?? [];
    const now = Date.now();
    const vessels: Vessel[] = [];

    for (const feature of raw) {
      if (!feature.geometry) continue;
      const v = feature.properties;
      const [lon, lat] = feature.geometry.coordinates;
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90) continue;
      const sog = v.sog === undefined || v.sog >= 102.3 ? 0 : v.sog;
      const cog = v.cog ?? 0;
      const heading = v.heading !== undefined && v.heading >= 0 && v.heading < 360
        ? v.heading
        : cog >= 0 && cog < 360 ? cog : 0;
      const status = statusFromNav(v.nav_status ?? 15, sog);
      const destination = cleanAisDestination(v.destination, resolveDestination);
      const { flag, flagCode } = flagFromMmsi(v.mmsi);
      const eta = v.eta ? decodeAisEta(this.packEta(v.eta), now) : undefined;

      vessels.push({
        id: `ow-${v.mmsi}`,
        name: (v.name || `MMSI ${v.mmsi}`).replace(/@+$/g, '').trim() || `MMSI ${v.mmsi}`,
        imo: v.imo ? String(v.imo) : '',
        mmsi: String(v.mmsi),
        type: v.type ? vesselTypeFromAis(v.type) : 'other',
        source: 'ais',
        flag,
        flagCode,
        callSign: v.callsign || undefined,
        latitude: lat,
        longitude: normalizeLongitude(lon),
        speed: Math.round(sog * 10) / 10,
        heading: Math.round(heading),
        status,
        destination,
        departurePort: '',
        arrivalPort: destination,
        eta: eta ?? '',
        vesselLength: v.length ?? 0,
        vesselWidth: v.beam ?? 0,
        capacityTEU: 0,
        operator: '',
        route: [],
        lastUpdated: v.position_at ?? v.seen ?? new Date(now).toISOString(),
        laneId: '',
        voyage: '',
        delayHours: 0,
        voyageDistanceNm: 0,
      });
    }

    this.lastFetchDetail = `${area} · ${fetchMs} ms · ${raw.length} raw → ${vessels.length} vessels`;
    return vessels;
  }

  private packEta(eta: OpenWatersProps['eta']): number {
    if (!eta) return 0;
    if (typeof eta === 'string') {
      const d = new Date(eta);
      if (Number.isNaN(d.getTime())) return 0;
      return ((d.getUTCMonth() + 1) << 16) | (d.getUTCDate() << 11) | (d.getUTCHours() << 6) | d.getUTCMinutes();
    }
    return (eta.month << 16) | (eta.day << 11) | (eta.hour << 6) | eta.minute;
  }
}
