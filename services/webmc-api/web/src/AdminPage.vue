<script setup lang="ts">
import { computed, onMounted, ref, watch, watchEffect } from 'vue';
import {
  NButton, NConfigProvider, NInput, NPagination, NSwitch, NTag,
  darkTheme, zhCN, enUS, type GlobalThemeOverrides,
} from 'naive-ui';
import * as api from './admin-api';
import { strings } from './messages';
import { styleTarget } from './style-target';
import type { Account, Overview, UserRow } from './types';

const locale = ref<'zh' | 'en'>('zh');
try { if (localStorage.getItem('webmc-language') === 'en') locale.value = 'en'; } catch { /* 禁用本地存储时使用中文 */ }
const t = computed(() => strings[locale.value]);
const user = ref<Account | null>(null);
const info = ref<Overview>();
const siteName = ref('');
const registration = ref(false);
const pending = ref('');
const notice = ref<'settingsSaved' | 'changed' | 'invalid' | 'failed' | 'loginRequired' | 'noAccess' | 'logoutFailed' | ''>('');
const success = computed(() => notice.value === 'settingsSaved' || notice.value === 'changed');
const page = ref(1);
const pageSize = 12;
const search = ref('');
const rows = computed(() => {
  const query = search.value.toLowerCase().trim();
  return (info.value?.accounts ?? []).filter(row => row.username.toLowerCase().includes(query) || row.id.includes(query));
});
const visible = computed(() => rows.value.slice((page.value - 1) * pageSize, page.value * pageSize));
watch(search, () => { page.value = 1; });
const date = computed(() => new Intl.DateTimeFormat(locale.value === 'en' ? 'en-US' : 'zh-CN', { dateStyle: 'medium', timeStyle: 'short' }));
const theme: GlobalThemeOverrides = { common: {
  primaryColor: '#b8ef85', primaryColorHover: '#cdf5a7', primaryColorPressed: '#9edb69',
  borderRadius: '6px', inputColor: '#091922', borderColor: '#314753', textColorBase: '#eaf2ed',
} };
watch(locale, value => { try { localStorage.setItem('webmc-language', value); } catch { /* 仅本页生效 */ } });
watchEffect(() => {
  document.documentElement.lang = locale.value === 'en' ? 'en' : 'zh-CN';
  document.title = `${t.value.title} · ${info.value?.settings.siteName || 'WebMC'}`;
});
async function run(key: string, task: () => Promise<void>) {
  if (pending.value) return;
  pending.value = key;
  notice.value = '';
  try { await task(); }
  catch (error) {
    if (error instanceof Error && ['401', '403'].includes(error.message)) {
      info.value = undefined;
      user.value = null;
      notice.value = 'loginRequired';
    } else notice.value = key === 'logout' ? 'logoutFailed' : 'failed';
  } finally { pending.value = ''; }
}
function refresh() {
  return run('refresh', async () => {
    user.value = await api.session();
    if (!user.value?.isAdmin) {
      info.value = undefined;
      notice.value = user.value ? 'noAccess' : 'loginRequired';
      return;
    }
    const initial = !info.value;
    const data = await api.overview();
    if (initial || siteName.value === info.value?.settings.siteName) siteName.value = data.settings.siteName;
    if (initial || registration.value === info.value?.settings.registrationEnabled) registration.value = data.settings.registrationEnabled;
    info.value = data;
    page.value = Math.min(page.value, Math.max(1, Math.ceil(rows.value.length / pageSize)));
  });
}
function save() {
  if (!siteName.value.trim() || [...siteName.value.trim()].length > 80) { notice.value = 'invalid'; return; }
  void run('settings', async () => {
    const result = await api.saveSettings({ siteName: siteName.value.trim(), registrationEnabled: registration.value });
    if (info.value) info.value.settings = result.settings;
    siteName.value = result.settings.siteName;
    notice.value = 'settingsSaved';
  });
}
function toggle(row: UserRow) {
  if (!window.confirm(row.active ? t.value.confirmDisable(row.username) : t.value.confirmEnable(row.username))) return;
  void run(row.id, async () => {
    row.active = (await api.setActive(row.id, !row.active)).active;
    notice.value = 'changed';
  });
}
function signOut() {
  void run('logout', async () => { await api.logout(); location.replace('/login'); });
}
onMounted(refresh);
</script>

<template>
  <NConfigProvider :theme="darkTheme" :theme-overrides="theme" :style-mount-target="styleTarget"
    :locale="locale === 'zh' ? zhCN : enUS" preflight-style-disabled>
    <header class="site-header">
      <a class="brand" href="/"><img :src="'/assets/brand-mark.svg'" alt="" width="34" height="34"><span>WEB<span class="brand-accent">MC</span></span></a>
      <nav class="main-nav" :aria-label="t.navAdmin">
        <a href="/">{{ t.navHome }}</a><a href="/account">{{ t.navAccount }}</a>
        <a href="/admin" aria-current="page" class="active">{{ t.navAdmin }}</a>
        <NButton v-if="user" text :disabled="!!pending" @click="signOut">{{ t.logout }}</NButton>
        <a v-else href="/login">{{ t.signIn }}</a>
      </nav>
    </header>
    <main class="admin-main">
      <div class="heading">
        <div><p class="eyebrow"><span class="eyebrow-dot"></span>{{ t.eyebrow }}</p><h1>{{ t.title }}</h1></div>
        <label>{{ t.language }} <select v-model="locale"><option value="zh">简体中文</option><option value="en">English</option></select></label>
      </div>
      <div class="feedback" role="status" aria-live="polite" :class="{ error: notice && !success }">
        {{ notice ? t[notice] : info ? t.intro : t.loading }}
        <NButton v-if="notice && !success && !info" size="small" @click="refresh">{{ t.retry }}</NButton>
      </div>
      <template v-if="info">
        <section aria-labelledby="settings">
          <div class="heading"><h2 id="settings">{{ t.settingsTitle }}</h2><small>{{ t.settingsIntro }}</small></div>
          <form @submit.prevent="save">
            <label><span>{{ t.siteName }}</span><NInput v-model:value="siteName" :disabled="!!pending" :maxlength="80" :placeholder="t.siteName" /></label>
            <div><label class="switch"><NSwitch v-model:value="registration" :disabled="!!pending" :aria-label="t.registration" />{{ t.registration }}</label><small>{{ t.registrationHint }}</small></div>
            <NButton type="primary" attr-type="submit" :loading="pending === 'settings'" :disabled="!!pending">{{ t.saveSettings }}</NButton>
          </form>
        </section>
        <section aria-labelledby="accounts">
          <div class="heading"><div><h2 id="accounts">{{ t.accountsTitle }}</h2>
            <small>{{ t.accountSummary(info.totalAccounts, info.accounts.length) }} {{ info.truncated ? t.truncated : '' }}</small></div>
            <div class="tools"><NInput v-model:value="search" clearable :placeholder="t.search" :input-props="{ 'aria-label': t.search }" />
              <NButton :disabled="!!pending" :loading="pending === 'refresh'" @click="refresh">{{ t.refresh }}</NButton></div>
          </div>
          <div class="table-wrap"><table>
            <thead><tr><th>{{ t.username }}</th><th>{{ t.role }}</th><th>{{ t.state }}</th><th>{{ t.created }}</th><th>{{ t.action }}</th></tr></thead>
            <tbody><tr v-for="row in visible" :key="row.id">
              <td><strong>{{ row.username }}</strong><small>{{ row.id }}</small></td>
              <td>{{ row.administrator ? t.administrator : t.player }}</td>
              <td><NTag :type="row.active ? 'success' : 'error'" size="small" round>{{ row.active ? t.active : t.inactive }}</NTag></td>
              <td>{{ date.format(new Date(row.createdAt)) }}</td>
              <td><span v-if="row.id === user?.id">{{ t.self }}</span>
                <NButton v-else size="small" :type="row.active ? 'error' : 'primary'" secondary :disabled="!!pending" :loading="pending === row.id" @click="toggle(row)">{{ row.active ? t.disable : t.enable }}</NButton></td>
            </tr><tr v-if="!visible.length"><td colspan="5">{{ t.noAccounts }}</td></tr></tbody>
          </table></div>
          <div class="pager"><small>{{ t.matched }} · {{ rows.length }}</small>
            <NPagination v-if="rows.length > pageSize" v-model:page="page" simple :page-size="pageSize" :item-count="rows.length" /></div>
        </section>
      </template>
    </main>
  </NConfigProvider>
</template>