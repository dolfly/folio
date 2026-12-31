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
  }

  return { mode, theme, currentBookId, currentBookTitle, settingsOpen, setMode, setTheme, setCurrentBook, setSettingsOpen };
});
