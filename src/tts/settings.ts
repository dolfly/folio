// Read-aloud settings. Kept under `folio.` so the existing settings sync
// (src/api/settings.ts) carries them between devices, like every other shelf
// preference. The cloud fallback is OFF by default: the local mili engine runs
// entirely on this device, and turning on the fallback sends text off-device.

export const CLOUD_FALLBACK_KEY = 'folio.tts.cloudFallback';

/** A subset of Storage so tests can pass a plain object. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Whether the cloud fallback (VoxCPM → edge-tts) may be used. Default false. */
export function getCloudFallback(storage: StorageLike): boolean {
  try {
    return storage.getItem(CLOUD_FALLBACK_KEY) === '1';
  } catch {
    return false;
  }
}

export function setCloudFallback(storage: StorageLike, on: boolean): void {
  storage.setItem(CLOUD_FALLBACK_KEY, on ? '1' : '0');
}
