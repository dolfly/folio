<script setup lang="ts">
import { computed, ref } from 'vue';
import { useAuthStore } from '@/stores/auth';
import { useCloudSyncStore } from '@/stores/cloudSync';
import { useI18n } from '@/i18n';

/**
 * The account + cloud-sync section inside Settings (DO-887). The engine renders
 * an empty `#cloud-sync-mount` placeholder in its Settings panel; LibraryView
 * teleports this component into it while Settings is open.
 *
 * Policy (see docs/cloud-sync-entry.md):
 *  - switch off (default): no login prompt, no account/cloud request;
 *  - switch on without a session: show login/register; the first sync runs only
 *    after login succeeds (the auth store does pull/merge/push on login);
 *  - switch off with a session: keep the session, stop syncing;
 *  - sign out: clear the session.
 */

const auth = useAuthStore();
const cloud = useCloudSyncStore();
const { t, locale } = useI18n();

const username = ref('');
const password = ref('');
const notice = ref<string | null>(null);

const busy = computed(() => auth.busy);

const lastSyncText = computed(() => {
  const at = auth.lastSyncedAt;
  if (!at) return '';
  return new Date(at).toLocaleString(locale.value);
});

function clearNotice() {
  notice.value = null;
}

/** Flip the switch. Turning it on with an existing session triggers a sync at once. */
function toggleEnabled() {
  clearNotice();
  const next = !cloud.enabled;
  cloud.setEnabled(next);
  if (next && auth.isLoggedIn) {
    void auth.syncNow().catch(() => {});
  }
}

async function signIn() {
  if (!username.value.trim() || !password.value) {
    notice.value = t('account.enterNameAndPassword');
    return;
  }
  try {
    await auth.login(username.value.trim(), password.value);
    clearNotice();
    username.value = '';
    password.value = '';
  } catch {
    /* the store records the error; keep the form open */
  }
}

async function createAccount() {
  if (!username.value.trim() || !password.value) {
    notice.value = t('account.enterNameAndPassword');
    return;
  }
  if (password.value.length < 8) {
    notice.value = t('account.passwordTooShort');
    return;
  }
  try {
    await auth.register(username.value.trim(), password.value);
    clearNotice();
    username.value = '';
    password.value = '';
  } catch {
    /* the store records the error; keep the form open */
  }
}

async function syncNow() {
  clearNotice();
  try {
    await auth.syncNow();
    notice.value = t('cloudSync.synced');
  } catch {
    notice.value = auth.error ?? t('account.syncFailed');
  }
}

async function signOut() {
  clearNotice();
  await auth.logout();
  username.value = '';
  password.value = '';
}
</script>

<template>
  <div class="cloud-sync">
    <div class="line">
      <span>{{ t('cloudSync.enable') }}</span>
      <button
        type="button"
        class="switch"
        role="switch"
        :aria-checked="cloud.enabled"
        :aria-label="cloud.enabled ? t('cloudSync.disableAria') : t('cloudSync.enableAria')"
        @click="toggleEnabled"
      ></button>
    </div>

    <template v-if="!cloud.enabled">
      <p class="cloud-hint">
        {{ t('cloudSync.disabledHint') }}
      </p>
    </template>

    <template v-else-if="!auth.isLoggedIn">
      <p class="cloud-hint">{{ t('cloudSync.signInHint') }}</p>
      <label class="cloud-field">
        <span>{{ t('account.name') }}</span>
        <input v-model="username" type="text" autocomplete="username" spellcheck="false" @keyup.enter="signIn" />
      </label>
      <label class="cloud-field">
        <span>{{ t('account.password') }}</span>
        <input v-model="password" type="password" autocomplete="current-password" @keyup.enter="signIn" />
      </label>
      <p v-if="auth.error || notice" class="cloud-error" role="alert">{{ auth.error || notice }}</p>
      <div class="cloud-actions">
        <button type="button" class="btn" :disabled="busy" @click="signIn">{{ t('account.signIn') }}</button>
        <button type="button" class="btn" :disabled="busy" @click="createAccount">{{ t('account.createAccount') }}</button>
      </div>
    </template>

    <template v-else>
      <p class="cloud-hint">
        {{ t('cloudSync.currentUser', { name: auth.user?.username ?? '' }) }}
      </p>
      <p v-if="auth.lastSyncedAt" class="cloud-hint">{{ t('cloudSync.lastSync', { time: lastSyncText }) }}</p>
      <p v-else class="cloud-hint">{{ t('cloudSync.neverSynced') }}</p>
      <p v-if="auth.error || notice" class="cloud-error" role="alert">{{ auth.error || notice }}</p>
      <div class="cloud-actions">
        <button type="button" class="btn" :disabled="busy" @click="syncNow">{{ t('account.syncNow') }}</button>
        <button type="button" class="btn" :disabled="busy" @click="signOut">{{ t('account.signOut') }}</button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.cloud-hint {
  margin: 0 0 12px;
  opacity: 0.75;
  font-size: 0.9rem;
  line-height: 1.45;
}
.cloud-field {
  display: block;
  margin-bottom: 12px;
}
.cloud-field span {
  display: block;
  margin-bottom: 5px;
  font-size: 0.85rem;
  opacity: 0.8;
}
.cloud-field input {
  width: 100%;
  box-sizing: border-box;
  padding: 9px 11px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--fg) 25%, transparent);
  background: transparent;
  color: var(--fg);
  font: inherit;
}
.cloud-field input:focus {
  outline: 2px solid var(--fill2);
  outline-offset: 1px;
}
.cloud-error {
  margin: 0 0 12px;
  color: #b33;
  font-size: 0.9rem;
}
.cloud-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}
</style>
