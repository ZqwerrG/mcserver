(() => {
  'use strict';
  const translations = {
    zh: {
      language: '界面语言', pageTitle: '首次设置 · WebMC', eyebrow: '首次启动 / 初始化设置', title: '欢迎使用 WebMC',
      intro: '完成首次配置后，主页和游戏服务就会开放。此向导会创建首位管理员，并设置站点名称与注册选项。',
      section: '初始配置', formTitle: '设置管理员与站点',
      formIntro: '数据库连接由部署配置中的 DATABASE_URL 管理；这里填写站点运行所需的初始设置。',
      tokenTitle: '需要一次性初始化凭证',
      tokenHelp: '启动服务后，凭证会显示在服务控制台日志中。仅部署管理员可以读取；成功完成后凭证立即失效。',
      tokenLabel: '一次性初始化凭证', tokenHint: '请粘贴日志中的 64 位十六进制凭证。',
      siteNameLabel: '站点名称', usernameLabel: '管理员用户名', usernameHint: '3～32 位字母、数字或下划线',
      passwordLabel: '管理员密码', passwordHint: '至少 8 字节；建议使用独立且不易猜测的密码。',
      confirmLabel: '确认管理员密码', registrationLabel: '开放用户自行注册',
      registrationHint: '关闭时，访客不能创建新账户。', submit: '完成初始化并进入站点',
      footer: '凭证与密码通过当前站点提交。公网部署请先启用 HTTPS。',
      loading: '正在检查服务器状态…', alreadyDone: '服务器已完成初始化，正在打开站点…',
      https: '请通过 HTTPS 打开站点后再提交管理员密码。', tokenInvalid: '初始化凭证须为 64 位十六进制字符。',
      passwordBytes: '密码须为 8～128 字节。', passwordMismatch: '两次输入的密码不一致。',
      working: '正在保存配置并创建管理员…', failed: '初始化失败，请检查凭证和配置后重试。',
    },
    en: {
      language: 'Language', pageTitle: 'First-run setup · WebMC', eyebrow: 'FIRST RUN / SERVER SETUP', title: 'Welcome to WebMC',
      intro: 'Complete the initial setup to open the home page and game services. This wizard creates the first administrator and sets the site name and registration option.',
      section: 'INITIAL CONFIGURATION', formTitle: 'Set up the administrator and site',
      formIntro: 'The database connection comes from DATABASE_URL in the deployment configuration. Set the initial site options here.',
      tokenTitle: 'A one-time setup token is required',
      tokenHelp: 'The token appears in the service console log after startup. Only the deployment operator should read it. It expires as soon as setup succeeds.',
      tokenLabel: 'One-time setup token', tokenHint: 'Paste the 64-character hexadecimal token from the log.',
      siteNameLabel: 'Site name', usernameLabel: 'Administrator username', usernameHint: '3–32 letters, numbers, or underscores',
      passwordLabel: 'Administrator password', passwordHint: 'At least 8 bytes. Use a unique, hard-to-guess password.',
      confirmLabel: 'Confirm administrator password', registrationLabel: 'Allow public registration',
      registrationHint: 'When disabled, visitors cannot create accounts.', submit: 'Finish setup and open the site',
      footer: 'The token and password are sent to this site. Enable HTTPS before using a public deployment.',
      loading: 'Checking server status…', alreadyDone: 'Setup is complete. Opening the site…',
      https: 'Open this site over HTTPS before submitting the administrator password.',
      tokenInvalid: 'The setup token must contain 64 hexadecimal characters.',
      passwordBytes: 'The password must be 8–128 bytes.', passwordMismatch: 'The passwords do not match.',
      working: 'Saving settings and creating the administrator…', failed: 'Setup failed. Check the token and settings, then try again.',
    },
  };
  const $ = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;
  const message = $<HTMLElement>('setup-message');
  const form = $<HTMLFormElement>('setup-form');
  const language = $<HTMLSelectElement>('language');
  try { language.value = localStorage.getItem('webmc-language') === 'en' ? 'en' : 'zh'; } catch { language.value = 'zh'; }
  type Key = keyof typeof translations.zh;
  let feedback: Key | undefined;
  const text = (key: Key) => translations[language.value === 'en' ? 'en' : 'zh'][key];
  function show(key?: Key) {
    feedback = key;
    message.textContent = key ? text(key) : '';
  }
  function applyLanguage() {
    document.documentElement.lang = language.value === 'en' ? 'en' : 'zh-CN';
    show(feedback);
    document.title = text('pageTitle');
    document.querySelectorAll<HTMLElement>('[data-i18n]').forEach((element) => {
      const key = element.dataset.i18n as Key;
      element.textContent = text(key);
    });
    language.setAttribute('aria-label', text('language'));
  }
  language.addEventListener('change', () => {
    try { localStorage.setItem('webmc-language', language.value); } catch { /* 仅本页生效 */ }
    applyLanguage();
  });
  applyLanguage();
  fetch('/api/setup/status', { cache: 'no-store', credentials: 'same-origin' })
    .then(async (response) => {
      if (!response.ok) throw new Error(text('failed'));
      const state = await response.json();
      if (!state.required) {
        show('alreadyDone');
        window.location.replace('/');
      }
    })
    .catch((error) => { show('failed'); message.dataset.state = 'error'; });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    message.dataset.state = 'info';
    show();
    if (window.location.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)) {
      show('https');
      message.dataset.state = 'error';
      return;
    }
    const setupToken = $('setup-token').value.trim();
    const password = $('password').value;
    const passwordConfirm = $('password-confirm').value;
    const bytes = new TextEncoder().encode(password).length;
    if (!/^[\da-f]{64}$/i.test(setupToken)) show('tokenInvalid');
    else if (bytes < 8 || bytes > 128) show('passwordBytes');
    else if (password !== passwordConfirm) show('passwordMismatch');
    if (message.textContent) { message.dataset.state = 'error'; return; }
    if (!form.reportValidity()) return;
    const button = $<HTMLButtonElement>('setup-submit');
    button.disabled = true;
    show('working');
    try {
      const response = await fetch('/api/setup/complete', {
        method: 'POST', cache: 'no-store', credentials: 'same-origin', redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ setupToken, siteName: $('site-name').value.trim(),
          username: $('username').value.trim(), password,
          registrationEnabled: $('registration-enabled').checked }),
      });
      if (!response.ok) throw new Error(text('failed'));
      window.location.replace('/');
    } catch (error) {
      show('failed');
      message.dataset.state = 'error';
    } finally { button.disabled = false; }
  });
})();
