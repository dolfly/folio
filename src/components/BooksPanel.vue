<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useAuthStore } from '@/stores/auth';
import { useBooksStore } from '@/stores/books';
import { formatBytes } from '@/api/books';
import { useI18n } from '@/i18n';
import type { Book } from '@/api/client';

const auth = useAuthStore();
const books = useBooksStore();
const { t } = useI18n();

const open = ref(false);
const notice = ref<string | null>(null);

const busy = computed(() => books.busy);

function openModal() {
  notice.value = null;
  open.value = true;
  if (auth.isLoggedIn) void books.refresh().catch(() => {});
}

function closeModal() {
  open.value = false;
}

async function retrieve(book: Book) {
  try {
    const { blob, filename } = await books.download(book.id);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch {
    notice.value = books.error;
  }
}

async function remove(book: Book) {
  const label = book.title || book.filename || t('books.thisBook');
  if (!window.confirm(t('books.removeConfirm', { label }))) return;
  try {
    await books.remove(book.id);
    notice.value = t('books.removed');
  } catch {
    notice.value = books.error;
  }
}

function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') closeModal();
}

onMounted(() => window.addEventListener('keydown', onKey));
onBeforeUnmount(() => window.removeEventListener('keydown', onKey));

// The add-book menu ("云端书柜") opens this modal; the header entry is gone (DO-886 R4).
defineExpose({ open: openModal });
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="books-overlay" role="presentation" @click.self="closeModal">
      <div class="books-modal" role="dialog" aria-modal="true" :aria-label="t('books.cloudBookshelf')">
        <h2>{{ t('books.cloudBookshelf') }}</h2>

        <template v-if="!auth.isLoggedIn">
          <p class="books-hint">
            {{ t('books.signInHint') }}
          </p>
        </template>

        <template v-else>
          <p class="books-hint">
            {{ t('books.signedInHint') }}
          </p>

          <p v-if="books.error || notice" class="books-error" role="alert">{{ books.error || notice }}</p>

          <ul v-if="books.count" class="books-list">
            <li v-for="book in books.books" :key="book.id" class="book-row">
              <div class="book-title">{{ book.title || book.filename || t('books.book') }}</div>
              <div class="book-meta">
                <span v-if="book.author">{{ book.author }} · </span>{{ formatBytes(book.sizeBytes) }}
              </div>
              <div class="book-buttons">
                <button type="button" class="btn" :disabled="busy" @click="retrieve(book)">{{ t('books.retrieve') }}</button>
                <button type="button" class="btn danger" :disabled="busy" @click="remove(book)">{{ t('books.delete') }}</button>
              </div>
            </li>
          </ul>
          <p v-else class="books-empty">{{ books.loaded ? t('books.noBooksYet') : t('books.loading') }}</p>
        </template>

        <div class="books-actions close">
          <button type="button" class="btn" @click="closeModal">{{ t('common.close') }}</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.books-overlay {
  position: fixed;
  inset: 0;
  display: grid;
  place-items: center;
  background: color-mix(in srgb, #000 35%, transparent);
  z-index: 40;
  padding: 24px;
}
.books-modal {
  width: min(460px, 100%);
  max-height: min(80vh, 640px);
  display: flex;
  flex-direction: column;
  padding: 22px 22px 16px;
  border-radius: 14px;
  background: var(--panel);
  box-shadow: var(--lift);
  color: var(--fg);
}
.books-modal h2 {
  margin: 0 0 6px;
  font-size: 1.05rem;
  font-weight: 650;
}
.books-hint {
  margin: 0 0 12px;
  opacity: 0.75;
  font-size: 0.9rem;
  line-height: 1.45;
}
.books-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  margin-bottom: 10px;
}
.books-actions.close {
  margin-top: 10px;
  margin-bottom: 0;
}
.books-error {
  margin: 0 0 10px;
  color: #b33;
  font-size: 0.9rem;
}
.books-empty {
  margin: 4px 0 10px;
  opacity: 0.6;
  font-size: 0.9rem;
}
.books-list {
  list-style: none;
  margin: 0;
  padding: 0;
  overflow-y: auto;
}
.book-row {
  padding: 10px 0;
  border-top: 1px solid color-mix(in srgb, var(--fg) 12%, transparent);
}
.book-title {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.book-meta {
  margin: 6px 0;
  font-size: 0.82rem;
  opacity: 0.65;
}
.book-buttons {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}
.book-buttons .danger {
  color: #b33;
}
</style>
