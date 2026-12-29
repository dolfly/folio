import { isSettingKey, type StorageLike } from '@/api/settings';

/**
 * Watch writes to the synced settings keys and call `onChanged` once the dust
 * settles (debounced). The engine writes settings with plain
 * `localStorage.setItem` calls scattered across its modules, so wrapping the
 * storage instance is the one hook that sees every change without touching the
 * engine. Returns a function that restores the original methods.
 */
export function watchSettings(
  storage: StorageLike,
  onChanged: () => void,
  delay = 800,
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      onChanged();
    }, delay);
  };

  const originalSet = storage.setItem.bind(storage);
  const originalRemove = storage.removeItem.bind(storage);

  storage.setItem = (key: string, value: string) => {
    originalSet(key, value);
    if (isSettingKey(key)) schedule();
  };
  storage.removeItem = (key: string) => {
    originalRemove(key);
    if (isSettingKey(key)) schedule();
  };

  return () => {
    if (timer) clearTimeout(timer);
    storage.setItem = originalSet;
    storage.removeItem = originalRemove;
  };
}
