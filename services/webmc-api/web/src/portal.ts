import type { Account, BrowserSession, Capabilities, Save, Saves, Session } from './types';
(() => {
  'use strict';
  const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
  const errorMessage = (error: unknown) => error instanceof Error ? error.message : '请求失败，请稍后重试。';
  const page = document.body.dataset.page;
  const MAX_UPLOAD = 128 * 1024 * 1024;
  const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
  let csrfToken: string | null = null;
  let currentAccount: Account | null = null;
  let sessionReady = false;
  let uploadLimit = MAX_UPLOAD;

  class ApiError extends Error {
    readonly status: number;
    constructor(status: number, message: string) { super(message); this.status = status; }
  }
  function message(id: string, text = '', state = 'info') {
    const element = document.getElementById(id);
    if (element) { element.textContent = text; element.dataset.state = state; }
  }
  type Options = {method?: string; body?: object; raw?: boolean; timeout?: number; binaryLimit?: number};
  function api(path: string, options: Options & {binaryLimit: number}): Promise<Uint8Array<ArrayBuffer>>;
  function api<T = unknown>(path: string, options?: Options): Promise<T>;
  async function api(path: string, { method = 'GET', body, raw = false, binaryLimit = 0, timeout = 30000 }: Options = {}): Promise<unknown> {
    const writing = method !== 'GET' && method !== 'HEAD';
    if (writing && !csrfToken) throw new ApiError(403, '页面验证尚未就绪，请刷新后重试。');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(path, {
        method, credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal,
        headers: {
          ...(writing ? { 'X-CSRF-Token': csrfToken! } : {}),
          ...(body !== undefined ? { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' } : {}),
        },
        body: body === undefined ? undefined : raw ? body as Blob : JSON.stringify(body),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw new ApiError(response.status, typeof data?.error === 'string' ? data.error : '服务暂时不可用，请稍后重试。');
      }
      if (binaryLimit) {
        const advertised = Number(response.headers.get('content-length'));
        if (!Number.isSafeInteger(advertised) || advertised < 1 || advertised > binaryLimit || !response.body) {
          await response.body?.cancel();
          throw new Error('存档大小无效，下载已取消。');
        }
        const reader = response.body.getReader();
        const chunks = [];
        let length = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            length += value.length;
            if (length > advertised || length > binaryLimit) throw new Error('下载内容超过限制。');
            chunks.push(value);
          }
          if (length !== advertised) throw new Error('存档下载不完整，请重试。');
          const bytes = new Uint8Array(length);
          let offset = 0;
          for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
          return bytes;
        } catch (error) { await reader.cancel().catch(() => {}); throw error; }
        finally { reader.releaseLock(); }
      }
      return await response.json();
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw new Error('请求超时，请检查网络后重试。');
      if (error instanceof TypeError) throw new Error('网络连接失败，请稍后重试。');
      throw error;
    } finally { clearTimeout(timer); }
  }
  function showAccount(account: Account | null) {
    currentAccount = account;
    if (page !== 'account') return;
    $('#account-content').hidden = !account;
    $('#account-gate').hidden = !!account;
    document.querySelectorAll<HTMLButtonElement>('[data-logout]').forEach((button) => { button.hidden = !account; });
    if (!account) {
      for (const id of ['profile-form', 'password-form', 'save-form']) document.querySelector<HTMLFormElement>(`#${id}`)?.reset();
      $('#sessions-list').replaceChildren();
      $('#saves-list').replaceChildren();
      return;
    }
    $('#player-name').textContent = account.name;
    $('#player-username').textContent = account.username;
    $('#profile-username').textContent = account.username;
    $('#profile-current-name').textContent = account.name;
    $<HTMLInputElement>('#profile-name').value = account.name;
  }
  async function refreshSession() {
    const data = await api<BrowserSession>('/api/browser/session');
    if (!/^[\da-f]{64}$/.test(data.csrfToken)) throw new Error('无法初始化页面验证，请刷新后重试。');
    csrfToken = data.csrfToken;
    sessionReady = true;
    showAccount(data.account);
    return data.account;
  }
  async function perform(container: HTMLElement, target: string, task: () => Promise<void>) {
    const buttons = container instanceof HTMLButtonElement ? [container] : [...container.querySelectorAll('button')];
    if (container.getAttribute('aria-busy') === 'true') return;
    const previous = buttons.map((button) => button.disabled);
    container.setAttribute('aria-busy', 'true');
    buttons.forEach((button) => { button.disabled = true; });
    message(target, '正在处理…');
    try { await task(); }
    catch (error) {
      message(target, errorMessage(error) || '操作失败，请稍后重试。', 'error');
      if (error instanceof ApiError && (error.status === 403 || (error.status === 401 && page === 'account'))) {
        try {
          const account = await refreshSession();
          if (page === 'account' && !account) message('account-status', '登录已失效，请重新登录。', 'error');
          else if (error.status === 403) message(target, '页面验证已更新，请确认后重新操作。', 'error');
        } catch { /* Preserve the original error without replaying a write request. */ }
      }
    } finally {
      container.removeAttribute('aria-busy');
      buttons.forEach((button, index) => { button.disabled = previous[index]; });
    }
  }
  function validPassword(input: HTMLInputElement) {
    const length = new TextEncoder().encode(input.value).length;
    input.setCustomValidity(length >= 8 && length <= 128 ? '' : '密码须为 8～128 字节，中文等字符可能占多个字节。');
    return input.reportValidity();
  }
  const date = (seconds: number) => Number.isFinite(seconds) ? new Date(seconds * 1000).toLocaleString('zh-CN') : '未知时间';
  function size(bytes: number) {
    if (!Number.isFinite(bytes) || bytes < 0) return '未知大小';
    if (bytes < 1024) return bytes + ' B';
    return bytes < 1024 * 1024 ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes / 1024 / 1024).toFixed(1) + ' MiB';
  }
  function node<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }
  function action(label: string, callback: () => void, danger = false) {
    const button = node('button', 'text-action' + (danger ? ' danger' : ''), label);
    button.type = 'button';
    button.addEventListener('click', callback);
    return button;
  }
  async function loadSessions() {
    const owner = currentAccount?.id;
    const data = await api<{ sessions: Session[] }>('/api/account/sessions');
    if (!owner || currentAccount?.id !== owner) return;
    const list = $('#sessions-list');
    list.replaceChildren();
    for (const session of data.sessions) {
      if (!uuid.test(session.id)) continue;
      const row = node('div', 'session-row');
      const copy = node('div');
      copy.append(node('strong', 'row-title', session.current ? '当前登录会话' : '其他登录会话'),
        node('span', 'row-meta', '创建于 ' + date(session.createdAt) + ' · 到期 ' + date(session.expiresAt)));
      const button = action(session.current ? '退出当前设备' : '撤销会话', () => {
        if (!window.confirm(session.current ? '确认退出当前设备？' : '确认撤销此会话？该设备将需要重新登录。')) return;
        void perform(button, 'sessions-message', async () => {
          const result = await api<{ current: boolean }>('/api/account/sessions/' + session.id, { method: 'DELETE' });
          if (result.current) {
            csrfToken = null;
            showAccount(null);
            message('account-status', '已退出当前设备。', 'success');
          } else { await loadSessions(); message('sessions-message', '会话已撤销。', 'success'); }
        });
      }, true);
      row.append(copy, button);
      list.append(row);
    }
    if (!list.children.length) list.append(node('p', 'empty-state', '暂无有效会话。'));
  }
  function saveState(text: string, state = 'info') {
    $('#saves-state').lastElementChild!.textContent = text;
    $('#saves-state').dataset.state = state;
  }
  async function downloadSave(save: Save) {
    const bytes = await api('/api/saves/' + save.id, { binaryLimit: MAX_UPLOAD, timeout: 300000 });
    if (bytes.length !== save.bytes || !/^[\da-f]{64}$/i.test(save.sha256)) throw new Error('存档元数据不匹配，下载已取消。');
    if (!globalThis.crypto?.subtle) throw new Error('浏览器无法校验存档，请使用 HTTPS 或本地安全连接。');
    const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    const actual = [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    if (actual !== save.sha256.toLowerCase()) throw new Error('存档完整性校验失败，文件未保存。');
    const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
    const link = node('a');
    link.href = blobUrl;
    link.download = (save.name.replace(/\.omcw$/i, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\.+$/, '') || 'World') + '.omcw';
    link.hidden = true;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
  }
  async function loadSaves() {
    const owner = currentAccount?.id;
    const data = await api<Saves>('/api/saves');
    if (!owner || currentAccount?.id !== owner) return;
    if (!Array.isArray(data.saves)) throw new Error('无法读取存档列表。');
    uploadLimit = Math.min(MAX_UPLOAD, Number.isSafeInteger(data.maxUploadBytes) ? data.maxUploadBytes : MAX_UPLOAD);
    const used = data.saves.reduce((total, save) => total + save.bytes, 0);
    saveState(data.saves.length + ' / 64 个存档 · 已用 ' + size(used) + ' / ' + size(data.quotaBytes));
    $('#save-form').hidden = false;
    const list = $('#saves-list');
    list.replaceChildren();
    for (const save of data.saves) {
      if (!uuid.test(save.id)) continue;
      const row = node('div', 'save-row');
      const copy = node('div');
      copy.append(node('strong', 'row-title', save.name), node('span', 'row-meta', size(save.bytes) + ' · ' + date(save.createdAt)));
      const actions = node('div', 'row-actions');
      const download = action('下载', () => void perform(actions, 'saves-message', async () => {
        await downloadSave(save);
        message('saves-message', '完整性校验通过，已开始保存文件。', 'success');
      }));
      const remove = action('删除', () => {
        if (!window.confirm('确认永久删除存档「' + save.name + '」？此操作无法撤销。')) return;
        void perform(actions, 'saves-message', async () => {
          await api('/api/saves/' + save.id, { method: 'DELETE' });
          await loadSaves();
          message('saves-message', '存档已删除。', 'success');
        });
      }, true);
      actions.append(download, remove);
      row.append(copy, actions);
      list.append(row);
    }
    if (!list.children.length) list.append(node('p', 'empty-state', '暂无云存档。上传游戏导出的 .omcw 文件，继续你的世界。'));
  }
  async function initSaves() {
    try {
      const capabilities = await api<Capabilities>('/api/capabilities');
      if (!currentAccount) return;
      if (!capabilities.cloudSaves) {
        $('#save-form').hidden = true;
        saveState('管理员尚未配置 WebDAV，云存档暂未启用。', 'disabled');
        return;
      }
      await loadSaves();
    } catch (error) { saveState(errorMessage(error), 'error'); }
  }
  async function loadHome() {
    const [health, ready, capabilities] = await Promise.allSettled([
      api('/healthz'), api('/readyz'), api<Capabilities>('/api/capabilities'),
    ]);
    if (capabilities.status === 'fulfilled' && typeof capabilities.value.siteName === 'string') {
      document.title = capabilities.value.siteName + ' · WebMC';
    }
    document.querySelectorAll('[data-service-state]').forEach((element) => {
      element.textContent = health.status === 'fulfilled' ? '服务在线' : '暂不可用';
      element.closest<HTMLElement>('.live-pill')!.dataset.state = health.status === 'fulfilled' ? 'success' : 'error';
    });
    document.querySelectorAll('[data-ready-state]').forEach((element) => {
      element.textContent = ready.status === 'fulfilled' ? '运行正常' : '数据库未就绪';
    });
    document.querySelectorAll('[data-cloud-state]').forEach((element) => {
      element.textContent = capabilities.status !== 'fulfilled' ? '暂不可用' : capabilities.value.cloudSaves ? '已启用' : '未配置';
    });
  }
  function bindForms() {
    const authForm = $<HTMLFormElement>('#auth-form');
    authForm?.addEventListener('submit', (event) => {
      event.preventDefault();
      const password = $<HTMLInputElement>('#password');
      $<HTMLInputElement>('#username').value = $<HTMLInputElement>('#username').value.trim();
      if (!sessionReady || !validPassword(password) || !authForm.reportValidity()) return;
      void perform(authForm, 'form-message', async () => {
        const result = await api<BrowserSession>('/api/browser/' + authForm.dataset.authAction, {
          method: 'POST', body: { username: $<HTMLInputElement>('#username').value, password: password.value },
        });
        csrfToken = result.csrfToken;
        authForm.reset();
        window.location.replace('/account');
      });
    });
    document.querySelectorAll<HTMLInputElement>('input[type="password"]').forEach((input) => {
      input.addEventListener('input', () => input.setCustomValidity(''));
    });
    document.querySelectorAll<HTMLButtonElement>('[data-logout]').forEach((button) => {
      button.addEventListener('click', () => void perform(button, 'account-status', async () => {
        await api('/api/browser/logout', { method: 'POST', body: {} });
        csrfToken = null;
        showAccount(null);
        window.location.replace('/login');
      }));
    });
    $('#profile-form')?.addEventListener('submit', (event) => {
      event.preventDefault();
      const form = event.currentTarget as HTMLFormElement;
      if (!form.reportValidity()) return;
      void perform(form, 'profile-message', async () => {
        const result = await api<{ account: Account }>('/api/account/update', { method: 'POST', body: { name: $<HTMLInputElement>('#profile-name').value.trim() } });
        showAccount(result.account);
        message('profile-message', '个人资料已保存。', 'success');
      });
    });
    $('#password-form')?.addEventListener('submit', (event) => {
      event.preventDefault();
      const form = event.currentTarget as HTMLFormElement;
      if (!validPassword($<HTMLInputElement>('#current-password')) || !validPassword($<HTMLInputElement>('#new-password')) || !form.reportValidity()) return;
      if (!window.confirm('修改密码将退出全部设备，包括当前设备。是否继续？')) return;
      void perform(form, 'password-message', async () => {
        await api('/api/account/password', { method: 'POST', body: {
          currentPassword: $<HTMLInputElement>('#current-password').value, newPassword: $<HTMLInputElement>('#new-password').value,
        } });
        form.reset();
        csrfToken = null;
        showAccount(null);
        message('account-status', '密码已更新，所有设备已退出。请使用新密码重新登录。', 'success');
      });
    });
    $('#revoke-others')?.addEventListener('click', (event) => {
      const button = event.currentTarget as HTMLButtonElement;
      if (!window.confirm('确认退出其他全部设备？当前设备将保持登录。')) return;
      void perform(button, 'sessions-message', async () => {
        await api('/api/account/sessions/revoke-others', { method: 'POST', body: {} });
        await loadSessions();
        message('sessions-message', '其他设备已全部退出。', 'success');
      });
    });
    $('#save-form')?.addEventListener('submit', (event) => {
      event.preventDefault();
      const form = event.currentTarget as HTMLFormElement;
      const file = $<HTMLInputElement>('#save-file').files?.[0];
      if (!form.reportValidity() || !file) return;
      if (!file.size || file.size > uploadLimit) { message('saves-message', '存档须非空，且不得超过 ' + size(uploadLimit) + '。', 'error'); return; }
      const name = $<HTMLInputElement>('#save-name').value.trim() || file.name.replace(/\.omcw$/i, '') || 'World';
      if ([...name].length > 64) { message('saves-message', '存档名称不得超过 64 个字符。', 'error'); return; }
      void perform(form, 'saves-message', async () => {
        await api('/api/saves?' + new URLSearchParams({ name }), { method: 'PUT', body: file, raw: true, timeout: 300000 });
        form.reset();
        await loadSaves();
        message('saves-message', '存档上传完成。', 'success');
      });
    });
  }
  async function boot() {
    bindForms();
    if (page === 'home') void loadHome();
    try {
      const account = await refreshSession();
      if (account && (page === 'login' || page === 'register')) { window.location.replace('/account'); return; }
      if (account?.isAdmin) {
        const navigation = document.querySelector('.main-nav');
        if (navigation && !navigation.querySelector('[data-admin-link]')) {
          const link = document.createElement('a');
          link.href = '/admin';
          link.dataset.adminLink = 'true';
          link.textContent = '管理后台';
          navigation.insertBefore(link, navigation.querySelector('a[href="/login"]'));
        }
      }
      if (account) document.querySelectorAll<HTMLAnchorElement>('.main-nav a[href="/login"], .main-nav a[href="/register"]').forEach((link) => {
        link.href = '/account';
        link.textContent = '个人后台';
      });
      if (page === 'account') {
        message('account-status');
        if (account) {
          void loadSessions().catch((error) => message('sessions-message', errorMessage(error), 'error'));
          void initSaves();
        }
      }
      $('#auth-form button[type="submit"]')?.removeAttribute('disabled');
    } catch (error) {
      if (page === 'account') message('account-status', '无法加载账户：' + errorMessage(error) + ' 请刷新重试。', 'error');
      else message('form-message', errorMessage(error), 'error');
    }
  }
  window.addEventListener('pageshow', (event) => { if (event.persisted) window.location.reload(); });
  void boot();
})();

