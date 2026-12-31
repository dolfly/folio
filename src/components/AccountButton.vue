<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useAuthStore } from '@/stores/auth';
import { useI18n } from '@/i18n';

const auth = useAuthStore();
const { t } = useI18n();

const open = ref(false);
const username = ref('');
const password = ref('');
const notice = ref<string | null>(null);

const busy = computed(() => auth.busy);

function openModal() {
  notice.value = null;
  open.value = true;
}

function closeModal() {
  open.value = false;
}

async function signIn() {
  if (!username.value || !password.value) {
    notice.value = t('account.enterNameAndPassword');
    return;
  }
  try {
    await auth.login(username.value.trim(), password.value);
    closeModal();
  } catch {
    /* the store records the message; keep the modal open */
  }
}

async function createAccount() {
  if (!username.value || !password.value) {
    notice.value = t('account.enterNameAndPassword');
    return;
  }
  if (password.value.length < 8) {
    notice.value = t('account.passwordTooShort');
    return;
  }
  try {
    await auth.register(username.value.trim(), password.value);
    closeModal();
  } catch {
    /* keep the modal open; the store shows the error */
  }
}

async function syncNow() {
  try {
    await auth.syncNow();
    notice.value = t('account.settingsInSync');
  } catch {
    notice.value = auth.error ?? t('account.syncFailed');
  }
}

async function signOut() {
  await auth.logout();
  username.value = '';
  password.value = '';
  notice.value = null;
  closeModal();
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
    id="account-btn"
    :aria-label="t('account.account')"
    :title="t('account.account')"
    aria-haspopup="dialog"
    :aria-expanded="open"
    @click="open ? closeModal() : openModal()"
  >
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="12" cy="8.2" r="3.6" />
      <path d="M5.2 19.4c.7-3.4 3.3-5.2 6.8-5.2s6.1 1.8 6.8 5.2" />
    </svg>
  </button>

  <Teleport to="body">
    <div v-if="open" class="account-overlay" role="presentation" @click.self="closeModal">
      <div class="account-modal" role="dialog" aria-modal="true" :aria-label="t('account.account')">
        <template v-if="!auth.isLoggedIn">
          <h2>{{ t('account.signIn') }}</h2>
          <p class="account-hint">
            {{ t('account.syncHint') }}
          </p>
          <label class="account-field">
            <span>{{ t('account.name') }}</span>
            <input v-model="username" type="text" autocomplete="username" spellcheck="false" @keyup.enter="signIn" />
          </label>
          <label class="account-field">
            <span>{{ t('account.password') }}</span>
            <input v-model="password" type="password" autocomplete="current-password" @keyup.enter="signIn" />
          </label>
          <p v-if="auth.error || notice" class="account-error" role="alert">{{ auth.error || notice }}</p>
          <div class="account-actions">
            <button type="button" class="btn" :disabled="busy" @click="signIn">{{ t('account.signIn') }}</button>
            <button type="button" class="btn" :disabled="busy" @click="createAccount">{{ t('account.createAccount') }}</button>
          </div>
        </template>

        <template v-else>
          <h2>{{ auth.user?.username }}</h2>
          <p class="account-hint">{{ t('account.signedIn') }}</p>
          <p v-if="auth.error || notice" class="account-error" role="alert">{{ auth.error || notice }}</p>
          <div class="account-actions">
            <button type="button" class="btn" :disabled="busy" @click="syncNow">{{ t('account.syncNow') }}</button>
            <button type="button" class="btn" :disabled="busy" @click="signOut">{{ t('account.signOut') }}</button>
          </div>
        </template>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.account-overlay {
  position: fixed;
  inset: 0;
  display: grid;
  place-items: center;
  background: color-mix(in srgb, #000 35%, transparent);
  z-index: 40;
  padding: 24px;
}
.account-modal {
  width: min(360px, 100%);
  padding: 22px 22px 18px;
  border-radius: 14px;
  background: var(--panel);
  box-shadow: var(--lift);
  color: var(--fg);
}
.account-modal h2 {
  margin: 0 0 6px;
  font-size: 1.05rem;
  font-weight: 650;
}
.account-hint {
  margin: 0 0 14px;
  opacity: 0.75;
  font-size: 0.9rem;
  line-height: 1.45;
}
.account-field {
  display: block;
  margin-bottom: 12px;
}
.account-field span {
  display: block;
  margin-bottom: 5px;
  font-size: 0.85rem;
  opacity: 0.8;
}
.account-field input {
  width: 100%;
  box-sizing: border-box;
  padding: 9px 11px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--fg) 25%, transparent);
  background: transparent;
  color: var(--fg);
  font: inherit;
}
.account-field input:focus {
  outline: 2px solid var(--fill2);
  outline-offset: 1px;
}
.account-error {
  margin: 0 0 12px;
  color: #b33;
  font-size: 0.9rem;
}
.account-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}
</style>
