import { ref } from 'vue';
import { defineStore } from 'pinia';

export type AppMode = 'shelf' | 'reader';
export type AppTheme = 'light' | 'dark' | 'color' | string;

/**
 * A reactive snapshot of where Folio is, mirrored from the imperative 3D engine
 * (which owns the WebGL scene and the DOM). Components read this store; the engine
 * writes it through the bridge in LibraryView. The engine remains the source of truth.
 */
export const useAppStore = defineStore('app', () => {
  const mode = ref<AppMode>('shelf');
  const theme = ref<AppTheme>('light');
  const currentBookId = ref<string | null>(null);
  const currentBookTitle = ref<string | null>(null);
  /** Whether the engine's side panel is showing Settings (drives the cloud-sync mount). */
  const settingsOpen = ref(false);
  /**
   * Bumped on every settings-open event so the `<Teleport>` re-mounts and
   * re-resolves `#cloud-sync-mount`. The engine rebuilds the panel body with
   * `innerHTML` (e.g. a language switch), which detaches the old mount node; a
   * repeated 'settings' event carries the same `true`, so without this key the
   * Teleport would keep writing into the detached node (DO-887).
   */
  const settingsMount = ref(0);

  function setMode(value: AppMode) {
    mode.value = value;
  }

  function setTheme(value: AppTheme) {
    theme.value = value;
  }

  function setCurrentBook(id: string | null, title: string | null) {
    currentBookId.value = id;
    currentBookTitle.value = title;
  }

  function setSettingsOpen(value: boolean) {
    settingsOpen.value = value;
    if (value) settingsMount.value += 1;
  }

  return {
    mode,
    theme,
    currentBookId,
    currentBookTitle,
    settingsOpen,
    settingsMount,
    setMode,
    setTheme,
    setCurrentBook,
    setSettingsOpen,
  };
});
