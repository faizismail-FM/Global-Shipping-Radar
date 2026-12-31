import type { DataSource } from '@/types';
import type { LiveAISSource } from './types';
import { DigitrafficAISSource } from './digitraffic';
import { OpenWatersAISSource } from './openwaters';

export type { LiveAISSource } from './types';
export { DigitrafficAISSource } from './digitraffic';
export { OpenWatersAISSource, DEFAULT_BOUNDS } from './openwaters';
export * from './codes';

const sources: Partial<Record<DataSource, LiveAISSource>> = {};

/** Live sources keyed by the `dataSource` setting. Add new providers here. */
export function getLiveSource(id: DataSource): LiveAISSource | null {
  if (id === 'simulated') return null;
  if (!sources[id]) {
    if (id === 'digitraffic') sources[id] = new DigitrafficAISSource();
    if (id === 'openwaters') sources[id] = new OpenWatersAISSource();
  }
  return sources[id] ?? null;
}
