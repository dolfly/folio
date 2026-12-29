<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useAuthStore } from '@/stores/auth';
import { useBooksStore } from '@/stores/books';
import { bookMetaError, formatBytes, trimMeta } from '@/api/books';
import type { Book } from '@/api/client';

const auth = useAuthStore();
const books = useBooksStore();

const open = ref(false);
const notice = ref<string | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);

/** Per-book edit drafts, keyed by book id. Kept in step with the store's list. */
const drafts = reactive<Record<string, { title: string; author: string }>>({});

watch(
  () => books.books,
  (list) => {
    for (const b of list) {
      if (!drafts[b.id]) drafts[b.id] = { title: b.title, author: b.author };
    }
    for (const id of Object.keys(drafts)) {
      if (!list.some((b) => String(b.id) === id)) delete drafts[id];
    }
  },
  { immediate: true },
);

const busy = computed(() => books.busy);

function openModal() {
  notice.value = null;
  open.value = true;
  if (auth.isLoggedIn) void books.refresh().catch(() => {});
}

function closeModal() {
  open.value = false;
}

function draftFor(book: Book) {
  return drafts[book.id] ?? (drafts[book.id] = { title: book.title, author: book.author });
}

async function pickAndUpload(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  try {
    await books.upload(file);
    notice.value = `Uploaded “${file.name}”.`;
  } catch {
    notice.value = books.error;
  }
}

async function save(book: Book) {
  const d = draftFor(book);
  const title = trimMeta(d.title);
  const author = trimMeta(d.author);
  const err = bookMetaError(title) || bookMetaError(author);
  if (err) {
    notice.value = err;
    return;
  }
  try {
    await books.updateMeta(book.id, title, author);
    notice.value = 'Description saved.';
  } catch {
    notice.value = books.error;
  }
}

async function download(book: Book) {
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
  const label = book.title || book.filename || 'this book';
  if (!window.confirm(`Remove “${label}” from the cloud?`)) return;
  try {
    await books.remove(book.id);
    notice.value = 'Removed.';
  } catch {
    notice.value = books.error;
  }
}

function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') closeModal();
}

onMounted(() => window.addEventListener('keydown', onKey));
onBeforeUnmount(() => window.removeEventListener('keydown', onKey));
</script>

<template>
  <button
    type="button"
    class="ib"
    id="books-btn"
    aria-label="Books"
    title="Cloud books"
    aria-haspopup="dialog"
    :aria-expanded="open"
    @click="open ? closeModal() : openModal()"
  >
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
      <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5z" />
      <path d="M4 20.5A2.5 2.5 0 0 1 6.5 18H20" />
    </svg>
  </button>

  <input
    ref="fileInput"
    type="file"
    hidden
    accept=".pdf,.epub,.txt,.md,application/pdf,application/epub+zip,text/plain"
    @change="pickAndUpload"
  />

  <Teleport to="body">
    <div v-if="open" class="books-overlay" role="presentation" @click.self="closeModal">
      <div class="books-modal" role="dialog" aria-modal="true" aria-label="Cloud books">
        <h2>Books</h2>

        <template v-if="!auth.isLoggedIn">
          <p class="books-hint">
            Sign in to keep your books in the cloud — upload them here and get
            them back on any device.
          </p>
        </template>

        <template v-else>
          <p class="books-hint">
            Uploaded books are stored in the cloud; edit their title and author,
            or download them back to a device.
          </p>
          <div class="books-actions">
            <button type="button" class="btn" :disabled="busy" @click="fileInput?.click()">Upload a book</button>
          </div>

          <p v-if="books.error || notice" class="books-error" role="alert">{{ books.error || notice }}</p>

          <ul v-if="books.count" class="books-list">
            <li v-for="book in books.books" :key="book.id" class="book-row">
              <div class="book-fields">
                <label>
                  <span>Title</span>
                  <input v-model="draftFor(book).title" type="text" spellcheck="false" />
                </label>
                <label>
                  <span>Author</span>
                  <input v-model="draftFor(book).author" type="text" spellcheck="false" />
                </label>
              </div>
              <div class="book-meta">{{ book.filename || 'book' }} · {{ formatBytes(book.sizeBytes) }}</div>
              <div class="book-buttons">
                <button type="button" class="btn" :disabled="busy" @click="save(book)">Save</button>
                <button type="button" class="btn" :disabled="busy" @click="download(book)">Download</button>
                <button type="button" class="btn danger" :disabled="busy" @click="remove(book)">Delete</button>
              </div>
            </li>
          </ul>
          <p v-else class="books-empty">{{ books.loaded ? 'No books yet.' : 'Loading…' }}</p>
        </template>

        <div class="books-actions close">
          <button type="button" class="btn" @click="closeModal">Close</button>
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
.book-fields {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
.book-fields label {
  display: block;
}
.book-fields span {
  display: block;
  margin-bottom: 3px;
  font-size: 0.78rem;
  opacity: 0.7;
}
.book-fields input {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--fg) 25%, transparent);
  background: transparent;
  color: var(--fg);
  font: inherit;
}
.book-fields input:focus {
  outline: 2px solid var(--fill2);
  outline-offset: 1px;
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
