<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { useAuthStore } from '@/stores/auth';
import { useI18n } from '@/i18n';
import { boxes } from '@/engine/text.js';
import type { FolioApp, PageWords } from '@/engine/main.js';
import { CloudTTSEngine, MAX_SYNC_CHARS, chunkForSync } from '@/tts/cloud';
import { loadMili, type LoadedMili, type MiliSentence } from '@/tts/mili';
import { defaultMiliAssets } from '@/tts/assets';
import { decodeAudio } from '@/tts/decode';
import { resample } from '@/tts/resample';
import { WebAudioSink } from '@/tts/sink';
import { getCloudFallback, setCloudFallback } from '@/tts/settings';
import type { LocalAdapter, CloudAdapter, CloudChunk } from '@/tts/readaloud';
import { PageReadAloud } from '@/tts/page-readaloud';
import { buildPageUnit, loadPosition, savePosition, type PageUnit } from '@/tts/page-units';
import type { PlaybackState } from '@/tts/player';

const props = defineProps<{ app: FolioApp | null }>();
const emit = defineEmits<{ (e: 'update:active', value: boolean): void }>();

const auth = useAuthStore();
const { t } = useI18n();

const active = ref(false); // a read-aloud session is live
const loading = ref(false);
const playback = ref<PlaybackState>('idle');
const cloudFallback = ref(getCloudFallback(localStorage));
const notice = ref<string | null>(null);
const progress = ref<{ done: number; total: number } | null>(null);
const badge = ref<{ source: 'local' | 'cloud'; degraded: boolean } | null>(null);

let engine: PageReadAloud | null = null;
let sink: WebAudioSink | null = null;
let mili: LoadedMili | null = null;
let miliPromise: Promise<LoadedMili> | null = null;
let raf = 0;

// Session navigation state (spread → page → sentence).
let bookId: string | null = null;
let pages: number[] = []; // the current spread's readable page numbers, in reading order
let pi = 0; // index into `pages` for the next page to read
let currentPage: number | null = null;
let currentSentence = 0;
let turningFrom: string | null = null; // spread key before an auto-turn
let lastPages = ''; // last seen spread key, to detect manual turns

function reader() {
  return props.app?.reader ?? null;
}

/** The current spread's pages in reading order (rtl flips left/right). */
function currentPages(): number[] {
  const r = reader();
  if (!r || !r.isOpen || r.phase !== 'reading' || !r.text) return [];
  const { left, right } = r.spreadPages();
  if (r.solo) {
    const p = r.pageHere();
    return p > 0 ? [p] : [];
  }
  const list = [left, right].filter((p): p is number => p != null && p > 0);
  return r.meta?.rtl ? list.reverse() : list;
}

function setNotice(msg: string | null) {
  notice.value = msg;
}

async function ensureMili(): Promise<LoadedMili> {
  if (mili) return mili;
  const pending = (miliPromise ??= loadMili({
    assets: defaultMiliAssets(),
    onProgress: (done, total) => {
      progress.value = total ? { done, total } : null;
    },
  }));
  try {
    mili = await pending;
  } catch (err) {
    // Drop the cached rejection so a later tap retries instead of failing
    // instantly, and clear any stale progress indicator.
    miliPromise = null;
    progress.value = null;
    throw err;
  }
  progress.value = null;
  return mili;
}

function localAdapter(m: LoadedMili): LocalAdapter {
  return {
    async *synthesize(text: string): AsyncIterable<MiliSentence> {
      for await (const chunk of m.synthesize(text)) {
        yield { ...chunk, audio: resample(chunk.audio, m.sampleRate, sink!.sampleRate) };
      }
    },
  };
}

function cloudAdapter(): CloudAdapter {
  const client = new CloudTTSEngine({ token: auth.token });
  return {
    async synthesize(text: string, allowFallback: boolean): Promise<CloudChunk[]> {
      const pieces = chunkForSync(text, MAX_SYNC_CHARS);
      const out: CloudChunk[] = [];
      for (const piece of pieces) {
        out.push(await client.synthesize(piece, allowFallback));
      }
      return out;
    },
  };
}

/** Wait until the page's words (with their places) are at hand, or the session ends. */
function waitForWords(page: number): Promise<PageWords | null> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (v: PageWords | null) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    const check = (): PageWords | null | 'pending' => {
      const r = reader();
      if (!active.value || !r?.text) {
        settle(null);
        return null;
      }
      const t = r.text.words(page);
      if (t) {
        settle(t);
        return t;
      }
      return 'pending';
    };
    if (check() !== 'pending') return;
    // Extraction is in flight. Resolve as soon as it lands (the `then` callback
    // fires on success) instead of guessing a wall-clock deadline that slow
    // devices — mili synthesis runs on the main thread — routinely blow past.
    const r = reader()!;
    const t = r.text!.words(page, (p) => settle(p));
    if (t) return settle(t);
    // Safety net: poll in case the callback path is skipped, and give up only
    // when the session ends or a broken page never yields words (generous grace,
    // not a per-page deadline: working pages resolve via the callback above).
    const started = performance.now();
    const poll = () => {
      if (settled) return;
      if (check() === 'pending') {
        if (performance.now() - started > 120000) settle(null);
        else setTimeout(poll, 250);
      }
    };
    setTimeout(poll, 250);
  });
}

function renderHighlight(page: number, from: number, to: number) {
  const r = reader();
  const t = r?.text?.words(page);
  if (!r?.ink || !t) return;
  const wash = boxes(t, from, to);
  if (!wash.length) return;
  r.ink.setOver({ page, wash });
}

function clearHighlight() {
  reader()?.ink?.setOver(null);
}

function savePositionNow() {
  if (!bookId || currentPage == null) return;
  savePosition(localStorage, { book: bookId, page: currentPage, sentence: currentSentence });
}

/** Start reading the current spread, optionally resuming at a saved page/sentence. */
function beginSpread(resume?: { page?: number; index?: number }) {
  if (!active.value) return;
  pages = currentPages();
  pi = 0;
  let resumeIdx = 0;
  if (resume?.page != null) {
    const at = pages.indexOf(resume.page);
    if (at >= 0) {
      pi = at;
      resumeIdx = resume.index ?? 0;
    }
  }
  void readNextPage(resumeIdx);
}

/** Find and read the next readable page in the current spread, else auto-turn. */
async function readNextPage(resumeIdx = 0) {
  if (!active.value || !engine) return;
  while (pi < pages.length) {
    const page = pages[pi];
    const t = await waitForWords(page);
    if (!t) {
      pi++;
      continue;
    }
    const unit = buildPageUnit(page, t.str);
    if (unit.sentences.length === 0) {
      pi++; // blank page: skip it safely
      continue;
    }
    if (resumeIdx >= unit.sentences.length) resumeIdx = 0;
    startPage(page, unit, resumeIdx);
    return;
  }
  autoTurn();
}

function startPage(page: number, unit: PageUnit, resumeIdx: number) {
  currentPage = page;
  currentSentence = resumeIdx;
  engine!.startPage(page, unit, resumeIdx).catch(() => {});
}

/** The spread is done: turn to the next one (rtl-aware), else end. */
function autoTurn() {
  const r = reader();
  if (!r || !active.value) return;
  const rtl = !!r.meta?.rtl;
  const before = currentPages().join(',');
  const ok = rtl ? r.prev() : r.next();
  if (!ok) {
    stop();
    return;
  }
  turningFrom = before;
  // loop() sees the spread change (or the turn settle back) and calls beginSpread().
}

/** A page finished mid-turn; stop producing that page without tearing down. */
function stopCurrentPage() {
  engine?.stop();
  clearHighlight();
  badge.value = null;
  playback.value = 'idle';
}

async function start() {
  const r = reader();
  const id = r?.meta?.id;
  if (!id || !r?.isOpen) {
    setNotice(t('readAloud.openABookFirst'));
    return;
  }
  setNotice(null);
  loading.value = true;
  try {
    sink = new WebAudioSink();
    await sink.resume();
    const m = await ensureMili();

    const local: LocalAdapter = localAdapter(m);
    const cloud: CloudAdapter = cloudAdapter();

    engine = new PageReadAloud({
      local,
      cloud,
      decode: (bytes) => decodeAudio(bytes, sink!.ctx),
      sink,
      cloudFallback: cloudFallback.value,
      sampleRate: sink.sampleRate,
      onSentence: (page, index, from, to) => {
        if (page !== currentPage) return;
        currentSentence = index;
        renderHighlight(page, from, to);
        const sent = engine?.player.currentSentence;
        badge.value = sent ? { source: sent.source, degraded: !!sent.degraded } : null;
        savePositionNow();
      },
      onPageEnd: (page) => {
        if (page !== currentPage) return;
        clearHighlight();
        pi++;
        void readNextPage(0);
      },
    });
    engine.player.onState((s) => (playback.value = s));
    engine.player.onError((e) => {
      setNotice(e.message);
      stop();
    });

    bookId = id;
    active.value = true;
    emit('update:active', true);
    const saved = loadPosition(localStorage, id);
    beginSpread(saved && saved.book === id ? { page: saved.page, index: saved.sentence } : undefined);
  } catch (err) {
    setNotice(err instanceof Error ? err.message : String(err));
  } finally {
    loading.value = false;
  }
}

function stop() {
  savePositionNow();
  engine?.stop();
  engine = null;
  sink?.close().catch(() => {});
  sink = null;
  active.value = false;
  emit('update:active', false);
  badge.value = null;
  playback.value = 'idle';
  clearHighlight();
  bookId = null;
  pages = [];
  pi = 0;
  currentPage = null;
  currentSentence = 0;
  turningFrom = null;
  lastPages = '';
}

function toggle() {
  if (active.value) stop();
  else void start();
}

function pauseResume() {
  if (playback.value === 'playing') engine?.pause();
  else if (playback.value === 'paused') {
    sink?.resume();
    engine?.resume();
  }
}

function toggleCloudFallback() {
  cloudFallback.value = !cloudFallback.value;
  setCloudFallback(localStorage, cloudFallback.value);
}

function loop() {
  if (engine) {
    engine.tick();
    if (active.value) {
      const r = reader();
      if (!r || r.phase !== 'reading') {
        // The reader closed (or is closing) underneath us: stop right away.
        stop();
      } else {
        const now = currentPages().join(',');
        if (turningFrom !== null) {
          if (now !== turningFrom) {
            // The auto-turn landed on a new spread: read it.
            turningFrom = null;
            void beginSpread();
          } else if (!r.flights.length && !r.fan) {
            // The turn settled back on the same spread (reversed or aborted):
            // recover by re-reading the current spread instead of killing the
            // session on a fixed timeout (slow devices take tens of seconds).
            turningFrom = null;
            void beginSpread();
          }
        } else if (lastPages !== '' && now !== '' && now !== lastPages) {
          // The user turned the page by hand: read the new spread instead.
          stopCurrentPage();
          void beginSpread();
        }
        lastPages = now;
      }
    }
  }
  raf = requestAnimationFrame(loop);
}

onMounted(() => {
  raf = requestAnimationFrame(loop);
});

onBeforeUnmount(() => {
  cancelAnimationFrame(raf);
  stop();
});

defineExpose({ toggle });
</script>

<template>
  <Teleport to="body">
    <!-- A compact status chip (no text strip): the reading now follows the page. -->
    <section v-if="active" class="tts-chip" :aria-label="t('readAloud.readAloud')">
      <button type="button" class="ib" @click="pauseResume" :aria-label="playback === 'playing' ? t('readAloud.pause') : t('readAloud.resume')">
        <svg v-if="playback === 'playing'" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><rect x="7" y="5" width="4" height="14" /><rect x="13" y="5" width="4" height="14" /></svg>
        <svg v-else viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
      </button>
      <button type="button" class="ib" @click="stop" :aria-label="t('readAloud.stop')">
        <svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="1.5" /></svg>
      </button>

      <span v-if="badge?.source === 'cloud'" class="tts-badge" :class="{ degraded: badge.degraded }">
        {{ t('readAloud.cloudSpeech') }}{{ badge.degraded ? t('readAloud.degraded') : '' }}
      </span>

      <button
        type="button"
        class="ib tts-cloud-toggle"
        :aria-pressed="cloudFallback"
        :aria-label="t('readAloud.cloudFallback')"
        :title="t('readAloud.cloudFallbackWarn')"
        @click="toggleCloudFallback"
      >
        <!-- Two-state icon: a plain cloud when the fallback is off, a cloud
             with a slash when it is on (DO-886 R3). -->
        <svg v-if="cloudFallback" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M6.3 18.5h10.9a3.6 3.6 0 0 0 .7-7.1 5.4 5.4 0 0 0-10.5-1.2A4 4 0 0 0 6.3 18.5z" />
          <path d="M4 4l16 16" />
        </svg>
        <svg v-else viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M6.3 18.5h10.9a3.6 3.6 0 0 0 .7-7.1 5.4 5.4 0 0 0-10.5-1.2A4 4 0 0 0 6.3 18.5z" />
        </svg>
      </button>
    </section>

    <!-- Load progress and failures surface regardless of whether the chip is up:
         a failed engine load happens before `active` flips. -->
    <div v-if="notice" class="tts-notice" role="alert">{{ notice }}</div>
    <div v-if="progress" class="tts-progress">
      {{ t('readAloud.downloadingModel', { pct: Math.round((progress.done / progress.total) * 100) }) }}
    </div>
  </Teleport>
</template>

<style scoped>
.tts-chip {
  position: fixed;
  left: 50%;
  bottom: calc(var(--b) + 80px);
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--panel) 92%, transparent);
  color: var(--fg);
  box-shadow: var(--lift);
  z-index: 35;
  backdrop-filter: blur(6px);
}
.tts-chip .ib {
  width: 32px;
  height: 32px;
  display: grid;
  place-items: center;
  border: none;
  background: transparent;
  color: var(--fg);
  cursor: pointer;
  border-radius: 8px;
}
.tts-chip .ib:hover {
  background: color-mix(in srgb, var(--fg) 10%, transparent);
}
.tts-chip svg {
  width: 18px;
  height: 18px;
}
.tts-badge {
  font-size: 0.78rem;
  padding: 3px 9px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--fill2) 18%, transparent);
  color: var(--fill2);
  white-space: nowrap;
}
.tts-badge.degraded {
  background: color-mix(in srgb, #b33 18%, transparent);
  color: #b33;
}
.tts-cloud-toggle {
  /* sits beside the pause/stop buttons; the .ib rule gives it the size/rounding */
}
.tts-cloud-toggle[aria-pressed='true'] {
  color: var(--fill2);
}
.tts-notice {
  position: fixed;
  left: 50%;
  bottom: 132px;
  transform: translateX(-50%);
  z-index: 36;
  max-width: min(680px, calc(100vw - 32px));
  padding: 8px 14px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--panel) 94%, transparent);
  color: #b33;
  font-size: 0.85rem;
  box-shadow: var(--lift);
}
.tts-progress {
  position: fixed;
  left: 50%;
  bottom: 132px;
  transform: translateX(-50%);
  z-index: 36;
  max-width: min(680px, calc(100vw - 32px));
  padding: 8px 14px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--panel) 94%, transparent);
  font-size: 0.85rem;
  opacity: 0.9;
  box-shadow: var(--lift);
}
</style>
