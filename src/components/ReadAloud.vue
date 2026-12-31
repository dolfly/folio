<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useAppStore } from '@/stores/app';
import { useAuthStore } from '@/stores/auth';
import { getText } from '@/engine/textstore.js';
import { joinPages } from '@/tts/text-source';
import { ReadAloud as Engine, type CloudAdapter, type CloudChunk, type LocalAdapter } from '@/tts/readaloud';
import { loadMili, type LoadedMili, type MiliSentence } from '@/tts/mili';
import { defaultMiliAssets } from '@/tts/assets';
import { CloudTTSEngine, MAX_SYNC_CHARS, chunkForSync } from '@/tts/cloud';
import { decodeAudio } from '@/tts/decode';
import { resample } from '@/tts/resample';
import { WebAudioSink } from '@/tts/sink';
import { getCloudFallback, setCloudFallback } from '@/tts/settings';
import { useI18n } from '@/i18n';
import type { Highlight, PlaybackState } from '@/tts/player';

const app = useAppStore();
const auth = useAuthStore();
const { t } = useI18n();

const active = ref(false); // a read-aloud session is live
const loading = ref(false);
const playback = ref<PlaybackState>('idle');
const cloudFallback = ref(getCloudFallback(localStorage));
const highlight = ref<Highlight | null>(null);
const notice = ref<string | null>(null);
const progress = ref<{ done: number; total: number } | null>(null);

const inReader = computed(() => app.mode === 'reader');

let engine: Engine | null = null;
let sink: WebAudioSink | null = null;
let mili: LoadedMili | null = null;
let miliPromise: Promise<LoadedMili> | null = null;
let raf = 0;

function highlightClass(i: number): string {
  if (!highlight.value) return '';
  return i >= highlight.value.charStart && i < highlight.value.charEnd ? 'said' : '';
}

/** The sentence's characters as a list, for the karaoke strip. */
const chars = computed(() => [...(highlight.value?.text ?? '')]);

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
    // instantly, and clear any stale progress indicator (DO-843 #4).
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

async function start() {
  const id = app.currentBookId;
  if (!id) {
    setNotice(t('readAloud.openABookFirst'));
    return;
  }
  setNotice(null);
  loading.value = true;
  try {
    const pages = await waitForText(id);
    if (!pages) {
      setNotice(t('readAloud.stillLoadingText'));
      return;
    }
    const text = joinPages(pages);
    if (!text) {
      setNotice(t('readAloud.nothingToRead'));
      return;
    }

    sink = new WebAudioSink();
    await sink.resume();
    const m = await ensureMili();

    const local: LocalAdapter = localAdapter(m);
    const cloud: CloudAdapter = cloudAdapter();

    engine = new Engine(text, {
      local,
      cloud,
      decode: (bytes) => decodeAudio(bytes, sink!.ctx),
      sink,
      cloudFallback: cloudFallback.value,
      sampleRate: sink.sampleRate,
    });
    engine.player.onState((s) => (playback.value = s));
    engine.player.onHighlight((h) => (highlight.value = h));
    engine.player.onError((e) => setNotice(e.message));
    engine.player.onEnd(() => {
      highlight.value = null;
    });

    active.value = true;
    void engine.start();
  } catch (err) {
    setNotice(err instanceof Error ? err.message : String(err));
  } finally {
    loading.value = false;
  }
}

/** The text store is filled in the background after opening; poll briefly. */
async function waitForText(id: string): Promise<string[] | null> {
  for (let i = 0; i < 6; i++) {
    const pages = await getText(id);
    if (pages) return pages;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return null;
}

function stop() {
  engine?.stop();
  engine = null;
  sink?.close().catch(() => {});
  sink = null;
  active.value = false;
  highlight.value = null;
  playback.value = 'idle';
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
  engine?.player.tick();
  raf = requestAnimationFrame(loop);
}

onMounted(() => {
  raf = requestAnimationFrame(loop);
});

onBeforeUnmount(() => {
  cancelAnimationFrame(raf);
  stop();
});
</script>

<template>
  <Teleport to="body">
    <!-- The read-aloud entry point, only in the reader. -->
    <button
      v-if="inReader && !active"
      type="button"
      class="tts-fab"
      :disabled="loading"
      :aria-label="t('readAloud.readAloud')"
      :title="t('readAloud.readThisBookAloud')"
      @click="start"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
        <path d="M11 5 6 9H3v6h3l5 4z" />
        <path d="M15.5 8.5a5 5 0 0 1 0 7" />
        <path d="M18 6a8.5 8.5 0 0 1 0 12" />
      </svg>
    </button>

    <!-- Karaoke strip + controls while a session is live. -->
    <section v-if="active" class="tts-strip" :aria-label="t('readAloud.readAloud')">
      <div class="tts-text" aria-live="off">
        <span
          v-for="(c, i) in chars"
          :key="i"
          class="tts-char"
          :class="highlightClass(i)"
        >{{ c }}</span>
      </div>

      <div class="tts-bar">
        <button type="button" class="ib" @click="pauseResume">
          <svg v-if="playback === 'playing'" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><rect x="7" y="5" width="4" height="14" /><rect x="13" y="5" width="4" height="14" /></svg>
          <svg v-else viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
        </button>
        <button type="button" class="ib" @click="stop" :aria-label="t('readAloud.stop')">
          <svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="1.5" /></svg>
        </button>

        <span v-if="highlight?.source === 'cloud'" class="tts-badge" :class="{ degraded: highlight?.degraded }">
          {{ t('readAloud.cloudSpeech') }}{{ highlight?.degraded ? t('readAloud.degraded') : '' }}
        </span>

        <label class="tts-toggle">
          <input type="checkbox" :checked="cloudFallback" @change="toggleCloudFallback" />
          <span>{{ t('readAloud.cloudFallback') }}</span>
        </label>
      </div>

      <div v-if="cloudFallback" class="tts-warn">
        {{ t('readAloud.cloudFallbackWarn') }}
      </div>
    </section>

    <!-- Load progress and failures surface here regardless of whether a
         playback strip is up: a failed engine load happens before `active`
         flips, so the old in-strip notice was unreachable (DO-843 #4). -->
    <div v-if="notice" class="tts-notice" role="alert">{{ notice }}</div>
    <div v-if="progress" class="tts-progress">
      {{ t('readAloud.downloadingModel', { pct: Math.round((progress.done / progress.total) * 100) }) }}
    </div>
  </Teleport>
</template>

<style scoped>
.tts-fab {
  position: fixed;
  right: 18px;
  bottom: 96px;
  width: 46px;
  height: 46px;
  border-radius: 50%;
  border: 1px solid color-mix(in srgb, var(--fg) 18%, transparent);
  background: var(--panel);
  color: var(--fg);
  box-shadow: var(--lift);
  cursor: pointer;
  z-index: 30;
  display: grid;
  place-items: center;
}
.tts-fab svg {
  width: 22px;
  height: 22px;
}
.tts-fab:disabled {
  opacity: 0.5;
  cursor: default;
}
.tts-strip {
  position: fixed;
  left: 50%;
  bottom: 18px;
  transform: translateX(-50%);
  width: min(680px, calc(100vw - 32px));
  padding: 12px 14px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--panel) 92%, transparent);
  color: var(--fg);
  box-shadow: var(--lift);
  z-index: 35;
  backdrop-filter: blur(6px);
}
.tts-text {
  font-size: 1.15rem;
  line-height: 1.9;
  max-height: 4.5em;
  overflow: hidden;
}
.tts-char {
  white-space: pre-wrap;
}
.tts-char.said {
  color: var(--fill2);
  font-weight: 650;
}
.tts-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}
.tts-bar .ib {
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  border: none;
  background: transparent;
  color: var(--fg);
  cursor: pointer;
  border-radius: 8px;
}
.tts-bar .ib:hover {
  background: color-mix(in srgb, var(--fg) 10%, transparent);
}
.tts-bar svg {
  width: 18px;
  height: 18px;
}
.tts-badge {
  margin-left: auto;
  font-size: 0.8rem;
  padding: 3px 9px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--fill2) 18%, transparent);
  color: var(--fill2);
}
.tts-badge.degraded {
  background: color-mix(in srgb, #b33 18%, transparent);
  color: #b33;
}
.tts-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 0.82rem;
  opacity: 0.85;
  cursor: pointer;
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
.tts-warn {
  margin-top: 8px;
  font-size: 0.82rem;
  color: color-mix(in srgb, #b33 82%, var(--fg));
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
