/**
 * 芽豆统一登录页。
 *
 * 由 nginx 接管 Logto 的 /sign-in、/register、/unknown-session 三个入口页，其余路径（API、OIDC、
 * 社交登录回调、找回密码等）仍由 Logto 自带页面处理。本页只负责界面，账号校验全部走 Logto 官方
 * Experience API（/api/experience/*）：页面与 Logto 同源，凭 Logto 写下的会话 cookie 关联到 App
 * 发起的那次 OIDC 授权，本页不保存任何凭证。调用顺序与 Logto 1.45 自带登录页
 * （packages/experience/src/apis/experience）一致，升级 Logto 时对照那里即可。
 */
(() => {
  'use strict';

  /** 预览页注入的钩子（模拟接口、拦截跳转）；线上为 null。 */
  const preview = window.__YADO_PREVIEW__ || null;

  // MARK: - 文案

  /** 界面文案：zh 为简体中文，en 为英文；缺失的键回落到英文。 */
  const STRINGS = {
    zh: {
      'doc.signIn': '登录 · 芽豆',
      'doc.register': '注册 · 芽豆',
      'doc.expired': '登录已失效 · 芽豆',
      'signIn.title': '欢迎回来',
      'signIn.subtitle': '登录芽豆账号，所有芽豆产品通用',
      'signIn.submit': '登录',
      'signIn.switchPrompt': '还没有账号？',
      'signIn.switchAction': '注册',
      'register.title': '创建芽豆账号',
      'register.subtitle': '注册一次，所有芽豆产品都能用',
      'motto': '少即是多。',
      'lang.label': '中',
      'lang.switch': 'Switch to English',
      'theme.toLight': '切换到浅色外观',
      'theme.toDark': '切换到深色外观',
      'register.submit': '创建账号',
      'register.switchPrompt': '已有账号？',
      'register.switchAction': '登录',
      'field.username': '用户名',
      'field.email': '邮箱',
      'field.usernameOrEmail': '用户名或邮箱',
      'field.password': '密码',
      'field.newPassword': '设置密码',
      'field.confirm': '再输一次密码',
      'chars.letters': '字母',
      'chars.lowercase': '小写字母',
      'chars.uppercase': '大写字母',
      'chars.numbers': '数字',
      'chars.underscore': '下划线',
      'chars.separator': '、',
      'chars.and': '和',
      'hint.username': '可以使用{chars}',
      'hint.passwordLength': '至少 {min} 位',
      'hint.passwordTypes': '至少 {min} 位，包含大写字母、小写字母、数字、符号中的 {count} 种',
      'password.show': '显示密码',
      'password.hide': '隐藏密码',
      'divider': '或',
      'social.continue': '通过 {name} 继续',
      'forgot': '忘记密码？',
      'terms.prefix': '继续即表示你同意',
      'terms.terms': '《用户协议》',
      'terms.privacy': '《隐私政策》',
      'terms.and': '和',
      'terms.suffix': '',
      'expired.title': '这次登录已失效',
      'expired.body': '登录页面停留太久或已经用过。请回到 App，重新点一次登录。',
      'status.done': '登录成功，正在返回',
      'error.usernameRequired': '请输入用户名',
      'error.identifierRequired': '请输入用户名或邮箱',
      'error.passwordRequired': '请输入密码',
      'error.usernameChars': '用户名只能使用{chars}',
      'error.usernameLength': '用户名最多 {max} 个字符',
      'error.passwordShort': '密码至少需要 {min} 位',
      'error.passwordLong': '密码最多 {max} 位',
      'error.passwordTypes': '密码需要包含大写字母、小写字母、数字、符号中的至少 {count} 种',
      'error.passwordRejected': '这个密码不符合要求，换一个试试',
      'error.confirmMismatch': '两次输入的密码不一致',
      'error.credentials': '用户名或密码不对',
      'error.usernameTaken': '这个用户名已经有人用了，换一个吧',
      'error.suspended': '这个账号已被停用',
      'error.tooMany': '尝试次数太多，请过一会儿再试',
      'error.network': '连不上服务器，请检查网络后再试',
      'error.unknown': '出了点问题，请稍后再试',
    },
    en: {
      'doc.signIn': 'Sign in · Yado',
      'doc.register': 'Create account · Yado',
      'doc.expired': 'Sign-in expired · Yado',
      'signIn.title': 'Welcome back',
      'signIn.subtitle': 'Sign in with your Yado account. It works in every Yado app.',
      'signIn.submit': 'Sign in',
      'signIn.switchPrompt': 'New to Yado?',
      'signIn.switchAction': 'Create an account',
      'register.title': 'Create your Yado account',
      'register.subtitle': 'Sign up once and use it in every Yado app.',
      'motto': 'Less is More.',
      'lang.label': 'EN',
      'lang.switch': '切换到中文',
      'theme.toLight': 'Switch to light appearance',
      'theme.toDark': 'Switch to dark appearance',
      'register.submit': 'Create account',
      'register.switchPrompt': 'Already have an account?',
      'register.switchAction': 'Sign in',
      'field.username': 'Username',
      'field.email': 'Email',
      'field.usernameOrEmail': 'Username or email',
      'field.password': 'Password',
      'field.newPassword': 'Create a password',
      'field.confirm': 'Re-enter password',
      'chars.letters': 'letters',
      'chars.lowercase': 'lowercase letters',
      'chars.uppercase': 'uppercase letters',
      'chars.numbers': 'numbers',
      'chars.underscore': 'underscores',
      'chars.separator': ', ',
      'chars.and': ' and ',
      'hint.username': 'Use {chars}',
      'hint.passwordLength': 'At least {min} characters',
      'hint.passwordTypes': 'At least {min} characters, using {count} of: uppercase, lowercase, numbers, symbols',
      'password.show': 'Show password',
      'password.hide': 'Hide password',
      'divider': 'or',
      'social.continue': 'Continue with {name}',
      'forgot': 'Forgot password?',
      'terms.prefix': 'By continuing, you agree to the ',
      'terms.terms': 'Terms of Use',
      'terms.privacy': 'Privacy Policy',
      'terms.and': ' and ',
      'terms.suffix': '.',
      'expired.title': 'This sign-in has expired',
      'expired.body': 'The page was open too long or was already used. Go back to the app and tap Sign in again.',
      'status.done': 'Signed in. Returning to the app.',
      'error.usernameRequired': 'Enter your username.',
      'error.identifierRequired': 'Enter your username or email.',
      'error.passwordRequired': 'Enter your password.',
      'error.usernameChars': 'Usernames can only use {chars}.',
      'error.usernameLength': 'Usernames can be up to {max} characters.',
      'error.passwordShort': 'Passwords need at least {min} characters.',
      'error.passwordLong': 'Passwords can be up to {max} characters.',
      'error.passwordTypes': 'Use at least {count} of: uppercase, lowercase, numbers, symbols.',
      'error.passwordRejected': 'This password isn’t allowed. Try another one.',
      'error.confirmMismatch': 'The passwords don’t match.',
      'error.credentials': 'Incorrect username or password.',
      'error.usernameTaken': 'That username is taken. Try another one.',
      'error.suspended': 'This account has been suspended.',
      'error.tooMany': 'Too many attempts. Try again in a little while.',
      'error.network': 'Can’t reach the server. Check your connection and try again.',
      'error.unknown': 'Something went wrong. Try again in a moment.',
    },
  };

  // MARK: - 环境

  /**
   * 浏览器存储读写；隐私模式等不可用时静默降级，只是少了记忆，不影响登录。
   * @param {() => Storage} area 取 sessionStorage 或 localStorage。
   */
  const makeStore = (area) => ({
    get(key) {
      try {
        return area().getItem(key);
      } catch {
        return null;
      }
    },
    set(key, value) {
      try {
        area().setItem(key, value);
      } catch {
        // 不可写时忽略
      }
    },
  });

  /** 本次登录会话内的记忆：app_id、ui_locales，与 Logto 自带页面共用。 */
  const storage = makeStore(() => sessionStorage);

  /** 跨会话的个人偏好：手动选过的语言与深浅色。 */
  const prefs = makeStore(() => localStorage);

  const query = new URLSearchParams(location.search);

  // 与 Logto 自带页面共用同一组键：社交登录、找回密码回落到 Logto 页面时仍能读到
  for (const key of ['app_id', 'ui_locales']) {
    const value = query.get(key);
    if (value) storage.set(key, value);
  }

  /** 发起登录的应用 ID；Logto 用它区分各应用的会话 cookie，须随每个 Experience API 请求带上。 */
  const appId = query.get('app_id') || storage.get('app_id');

  /** 界面语言：优先用手动切换过的语言，其次 OIDC 请求里的 ui_locales，最后是浏览器语言。 */
  let lang = ['zh', 'en'].includes(prefs.get('yado.lang'))
    ? prefs.get('yado.lang')
    : pickLanguage(query.get('ui_locales') || storage.get('ui_locales'));

  /**
   * 从语言标签列表中选出界面语言。
   * @param {string | null} uiLocales 空格分隔的 BCP 47 标签。
   * @returns {'zh' | 'en'}
   */
  function pickLanguage(uiLocales) {
    const tags = [
      ...(uiLocales ? uiLocales.split(/\s+/) : []),
      ...(navigator.languages || []),
      navigator.language || '',
    ];
    for (const tag of tags) {
      const lower = tag.toLowerCase();
      if (lower.startsWith('zh')) return 'zh';
      if (lower.startsWith('en')) return 'en';
    }
    return 'en';
  }

  /**
   * 取文案并替换 {占位符}。
   * @param {string} key 文案键。
   * @param {Record<string, string | number>} [vars] 占位符取值。
   */
  function t(key, vars) {
    const template = STRINGS[lang][key] ?? STRINGS.en[key] ?? key;
    return vars ? template.replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match)) : template;
  }

  /** 当前是否偏好减弱动态效果。 */
  const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // MARK: - 登录体验配置

  /** 读不到 Logto 配置时使用的兜底值，与线上当前配置一致：仅用户名 + 密码，可登录可注册。 */
  const DEFAULT_SIE = {
    signInMode: 'SignInAndRegister',
    signIn: { methods: [{ identifier: 'username', password: true }] },
    signUp: { identifiers: ['username'], password: true },
    passwordPolicy: { length: { min: 6, max: 256 }, characterTypes: { min: 1 } },
    usernamePolicy: {
      maxLength: 128,
      allowedChars: { lowercase: true, uppercase: true, numbers: true, underscore: true },
    },
    socialConnectors: [],
    forgotPassword: { email: false, phone: false },
    termsOfUseUrl: null,
    privacyPolicyUrl: null,
  };

  /** 拉取 Logto 后台的登录体验配置（登录方式、密码策略、社交连接器等），失败时返回 null。 */
  async function loadSignInExperience() {
    if (preview?.signInExperience) return preview.signInExperience;
    try {
      const response = await fetch('/api/.well-known/sign-in-exp', {
        headers: { 'Accept-Language': acceptLanguage() },
        credentials: 'same-origin',
      });
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  }

  /** 登录时可配合密码使用的标识类型，如 username、email。 */
  function passwordIdentifiers() {
    const methods = state.sie.signIn?.methods || [];
    const types = methods.filter((method) => method.password).map((method) => method.identifier);
    return types.length ? types : ['username'];
  }

  function canSignIn() {
    return state.sie.signInMode !== 'Register';
  }

  /** 是否开放用户名 + 密码注册；其他注册方式（邮箱验证码等）本页不处理，交给 Logto 页面。 */
  function canRegister() {
    const signUp = state.sie.signUp || {};
    return state.sie.signInMode !== 'SignIn' && (signUp.identifiers || []).includes('username') && signUp.password;
  }

  // MARK: - Experience API

  /** Experience API 返回的错误，`field` 记录出错的是哪一步对应的输入框。 */
  class ExperienceError extends Error {
    /**
     * @param {string} code Logto 错误码，如 session.invalid_credentials；网络失败为 network。
     * @param {string | null} [serverMessage] Logto 按 Accept-Language 本地化好的说明。
     * @param {string} [field] 出错的输入框：username / password。
     */
    constructor(code, serverMessage, field) {
      super(serverMessage || code);
      this.code = code;
      this.serverMessage = serverMessage || null;
      this.field = field;
    }
  }

  function acceptLanguage() {
    return lang === 'zh' ? 'zh-CN' : 'en';
  }

  /**
   * 调用 Logto 接口；成功返回 JSON（204 时为 null），失败抛出 ExperienceError。
   * @param {string} method HTTP 方法。
   * @param {string} path 接口路径。
   * @param {object} [body] JSON 请求体。
   * @param {string} [field] 本步对应的输入框，用于把错误标在正确的位置。
   */
  async function call(method, path, body, field) {
    if (preview?.call) return preview.call(method, path, body, field, ExperienceError);

    const headers = { 'Accept-Language': acceptLanguage() };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (appId) headers['Logto-App-Id'] = appId;

    let response;
    try {
      response = await fetch(path, {
        method,
        headers,
        credentials: 'same-origin',
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ExperienceError('network', null, field);
    }

    const data = await response.json().catch(() => null);
    if (!response.ok) {
      throw new ExperienceError(data?.code || `http.${response.status}`, data?.message, field);
    }
    return data;
  }

  /**
   * 密码登录：开启 SignIn 交互 → 校验密码 → 用校验结果识别用户 → 提交。
   * @param {{ type: string, value: string }} identifier 登录标识。
   * @param {string} password 密码。
   * @returns {Promise<{ redirectTo: string }>}
   */
  async function signInWithPassword(identifier, password) {
    await call('PUT', '/api/experience', { interactionEvent: 'SignIn' });
    const verification = await call('POST', '/api/experience/verification/password', { identifier, password }, 'password');
    await call('POST', '/api/experience/identification', { verificationId: verification?.verificationId });
    return call('POST', '/api/experience/submit');
  }

  /**
   * 用户名注册：开启 Register 交互 → 写入用户名 → 写入密码 → 创建用户 → 提交。
   * @param {string} username 用户名。
   * @param {string} password 密码。
   * @returns {Promise<{ redirectTo: string }>}
   */
  async function registerWithUsername(username, password) {
    await call('PUT', '/api/experience', { interactionEvent: 'Register' });
    await call('POST', '/api/experience/profile', { type: 'username', value: username }, 'username');
    await call('POST', '/api/experience/profile', { type: 'password', value: password }, 'password');
    await call('POST', '/api/experience/identification', {});
    return call('POST', '/api/experience/submit');
  }

  /** 进入页面时确认 Logto 会话还在；只有明确报“会话不存在”才切到失效页，其他失败留到提交时再处理。 */
  async function checkSession() {
    try {
      await call('GET', '/api/experience/interaction');
    } catch (error) {
      if (error.code === 'session.not_found') showExpired();
    }
  }

  // MARK: - 状态与元素

  const $ = (id) => document.getElementById(id);

  const els = {
    viewForm: $('view-form'),
    viewExpired: $('view-expired'),
    title: $('title'),
    subtitle: $('subtitle'),
    form: $('form'),
    formError: $('form-error'),
    submit: $('submit'),
    submitLabel: $('submit-label'),
    reveal: $('password-reveal'),
    forgot: $('forgot'),
    social: $('social'),
    divider: $('divider'),
    socialList: $('social-list'),
    switchRow: $('switch'),
    switchPrompt: $('switch-prompt'),
    switchAction: $('switch-action'),
    terms: $('terms'),
    status: $('status'),
  };

  /** 三个输入框及其所在字段、标签、说明行。 */
  const fields = Object.fromEntries(
    ['username', 'password', 'confirm'].map((name) => [
      name,
      { root: $(`field-${name}`), input: $(name), label: $(`${name}-label`), note: $(`${name}-note`), hint: '' },
    ])
  );

  const state = {
    /** 当前模式：signIn / register / expired。 */
    mode: 'signIn',
    /** 是否正在请求，期间禁用表单。 */
    busy: false,
    /** Logto 登录体验配置，加载完成前为兜底值。 */
    sie: DEFAULT_SIE,
  };

  // MARK: - 校验

  /** 按用户名策略列出允许的字符类别文案，如“字母、数字和下划线”。 */
  function usernameCharsText() {
    const allowed = { ...DEFAULT_SIE.usernamePolicy.allowedChars, ...(state.sie.usernamePolicy?.allowedChars || {}) };
    const parts = [];
    if (allowed.lowercase && allowed.uppercase) parts.push(t('chars.letters'));
    else if (allowed.lowercase) parts.push(t('chars.lowercase'));
    else if (allowed.uppercase) parts.push(t('chars.uppercase'));
    if (allowed.numbers) parts.push(t('chars.numbers'));
    if (allowed.underscore) parts.push(t('chars.underscore'));
    if (parts.length < 2) return parts.join('');
    return parts.slice(0, -1).join(t('chars.separator')) + t('chars.and') + parts[parts.length - 1];
  }

  /** 按用户名策略拼出允许字符的正则。 */
  function usernamePattern() {
    const allowed = { ...DEFAULT_SIE.usernamePolicy.allowedChars, ...(state.sie.usernamePolicy?.allowedChars || {}) };
    const ranges = [
      allowed.lowercase ? 'a-z' : '',
      allowed.uppercase ? 'A-Z' : '',
      allowed.numbers ? '0-9' : '',
      allowed.underscore ? '_' : '',
    ].join('');
    return new RegExp(`^[${ranges || 'A-Za-z0-9_'}]+$`);
  }

  function passwordPolicy() {
    const policy = state.sie.passwordPolicy || {};
    return {
      min: policy.length?.min ?? 6,
      max: policy.length?.max ?? 256,
      types: policy.characterTypes?.min ?? 1,
    };
  }

  /** 统计密码用到了几类字符：小写、大写、数字、符号。 */
  function characterTypeCount(password) {
    return [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z\d]/].filter((pattern) => pattern.test(password)).length;
  }

  /**
   * 提交前的本地校验，只拦明显不合规的输入，最终以 Logto 的结果为准。
   * @returns {Array<[string, string]>} 出错的字段与提示，按页面顺序排列。
   */
  function validate(username, password, confirm) {
    const problems = [];
    if (state.mode === 'signIn') {
      const types = passwordIdentifiers();
      if (!username) problems.push(['username', t(types.includes('email') ? 'error.identifierRequired' : 'error.usernameRequired')]);
      if (!password) problems.push(['password', t('error.passwordRequired')]);
      return problems;
    }

    const maxLength = state.sie.usernamePolicy?.maxLength ?? 128;
    if (!username) problems.push(['username', t('error.usernameRequired')]);
    else if (!usernamePattern().test(username)) problems.push(['username', t('error.usernameChars', { chars: usernameCharsText() })]);
    else if (username.length > maxLength) problems.push(['username', t('error.usernameLength', { max: maxLength })]);

    const policy = passwordPolicy();
    if (password.length < policy.min) problems.push(['password', t('error.passwordShort', { min: policy.min })]);
    else if (password.length > policy.max) problems.push(['password', t('error.passwordLong', { max: policy.max })]);
    else if (characterTypeCount(password) < policy.types) problems.push(['password', t('error.passwordTypes', { count: policy.types })]);
    else if (password !== confirm) problems.push(['confirm', t('error.confirmMismatch')]);
    return problems;
  }

  // MARK: - 错误展示

  /** 把 Logto 错误码翻译成本页文案；未覆盖的错误码直接使用 Logto 本地化好的说明。 */
  function messageFor(error) {
    const code = error.code || 'unknown';
    switch (code) {
      case 'network':
        return t('error.network');
      case 'session.invalid_credentials':
        return t('error.credentials');
      case 'user.username_already_in_use':
        return t('error.usernameTaken');
      case 'user.suspended':
        return t('error.suspended');
      case 'password.rejected':
        return error.serverMessage || t('error.passwordRejected');
      case 'guard.invalid_input':
        if (error.field === 'username') return t('error.usernameChars', { chars: usernameCharsText() });
        break;
      default:
        break;
    }
    if (/too_many|blocked|attempts?_exceeded/.test(code)) return t('error.tooMany');
    return error.serverMessage || t('error.unknown');
  }

  /** 错误应该标在哪个输入框上；返回 null 时显示在按钮上方。 */
  function fieldFor(error) {
    const code = error.code || '';
    if (code === 'session.invalid_credentials' || code === 'password.rejected') return 'password';
    if (code === 'user.username_already_in_use') return 'username';
    if (code === 'network' || code.startsWith('http.') || /too_many|blocked|exceeded/.test(code)) return null;
    return error.field || null;
  }

  function showFieldError(name, message) {
    const field = fields[name];
    field.root.classList.add('is-invalid');
    field.input.setAttribute('aria-invalid', 'true');
    field.note.textContent = message;
  }

  function clearFieldError(name) {
    const field = fields[name];
    field.root.classList.remove('is-invalid');
    field.input.removeAttribute('aria-invalid');
    field.note.textContent = field.hint;
  }

  function clearErrors() {
    Object.keys(fields).forEach(clearFieldError);
    els.formError.textContent = '';
  }

  function handleError(error) {
    if (error.code === 'session.not_found') {
      showExpired();
      return;
    }
    const message = messageFor(error);
    const field = fieldFor(error);
    if (field && !fields[field].root.hidden) {
      showFieldError(field, message);
      fields[field].input.focus();
    } else {
      els.formError.textContent = message;
    }
    if (!(error instanceof ExperienceError)) console.error(error);
  }

  // MARK: - 渲染

  function setBusy(busy) {
    state.busy = busy;
    els.submit.classList.toggle('is-busy', busy);
    els.submit.setAttribute('aria-busy', String(busy));
    Object.values(fields).forEach(({ input }) => {
      input.readOnly = busy;
    });
    els.switchAction.disabled = busy;
  }

  /** 设置字段的常驻说明（注册时的格式提示），无错误时显示在输入框下方。 */
  function setHint(name, hint) {
    fields[name].hint = hint;
    if (!fields[name].root.classList.contains('is-invalid')) fields[name].note.textContent = hint;
  }

  function setRevealed(revealed) {
    els.reveal.setAttribute('aria-pressed', String(revealed));
    els.reveal.setAttribute('aria-label', t(revealed ? 'password.hide' : 'password.show'));
    fields.password.input.type = revealed ? 'text' : 'password';
    fields.confirm.input.type = revealed ? 'text' : 'password';
  }

  /** 按当前模式与 Logto 配置刷新表单文案和可见元素。 */
  function render({ animate = false } = {}) {
    const isRegister = state.mode === 'register';
    const prefix = isRegister ? 'register' : 'signIn';

    document.title = t(isRegister ? 'doc.register' : 'doc.signIn');
    els.title.textContent = t(`${prefix}.title`);
    els.subtitle.textContent = t(`${prefix}.subtitle`);
    els.submitLabel.textContent = t(`${prefix}.submit`);

    // 用户名
    const identifierTypes = passwordIdentifiers();
    const username = fields.username;
    if (isRegister) username.label.textContent = t('field.username');
    else if (identifierTypes.includes('email') && identifierTypes.includes('username')) username.label.textContent = t('field.usernameOrEmail');
    else if (identifierTypes.includes('email')) username.label.textContent = t('field.email');
    else username.label.textContent = t('field.username');
    username.input.type = !isRegister && identifierTypes.length === 1 && identifierTypes[0] === 'email' ? 'email' : 'text';
    username.input.setAttribute('autocomplete', 'username');
    setHint('username', isRegister ? t('hint.username', { chars: usernameCharsText() }) : '');

    // 密码：注册时给出策略提示，并告诉 iOS 钥匙串生成符合策略的强密码
    const policy = passwordPolicy();
    fields.password.label.textContent = t(isRegister ? 'field.newPassword' : 'field.password');
    fields.password.input.setAttribute('autocomplete', isRegister ? 'new-password' : 'current-password');
    fields.password.input.setAttribute('enterkeyhint', isRegister ? 'next' : 'go');
    if (isRegister) {
      fields.password.input.setAttribute('passwordrules', `minlength: ${policy.min}; maxlength: ${Math.min(policy.max, 64)};`);
    } else {
      fields.password.input.removeAttribute('passwordrules');
    }
    setHint(
      'password',
      isRegister
        ? policy.types > 1
          ? t('hint.passwordTypes', { min: policy.min, count: policy.types })
          : t('hint.passwordLength', { min: policy.min })
        : ''
    );

    fields.confirm.root.hidden = !isRegister;
    fields.confirm.label.textContent = t('field.confirm');
    if (!isRegister) fields.confirm.input.value = '';

    setRevealed(els.reveal.getAttribute('aria-pressed') === 'true');

    // 切换入口：另一种模式不可用时隐藏
    const canSwitch = isRegister ? canSignIn() : canRegister();
    els.switchRow.hidden = !canSwitch;
    els.switchPrompt.textContent = t(`${prefix}.switchPrompt`);
    els.switchAction.textContent = t(`${prefix}.switchAction`);

    // 找回密码：只在 Logto 开启了邮箱或手机号找回时出现，流程交给 Logto 页面
    const forgot = state.sie.forgotPassword || {};
    els.forgot.hidden = isRegister || !(forgot.email || forgot.phone);
    els.forgot.textContent = t('forgot');
    els.forgot.href = `/forgot-password${location.search}`;

    renderSocial();
    renderTerms();
    clearErrors();

    if (animate && !reduceMotion()) {
      els.viewForm.classList.remove('is-entering');
      void els.viewForm.offsetWidth;
      els.viewForm.classList.add('is-entering');
    }
  }

  /** 社交登录按钮：跳到 Logto 的 direct sign-in 入口，授权与回调都由 Logto 处理。 */
  function renderSocial() {
    const connectors = state.sie.socialConnectors || [];
    els.social.hidden = connectors.length === 0;
    els.divider.textContent = t('divider');
    els.socialList.replaceChildren(
      ...connectors.map((connector) => {
        const link = document.createElement('a');
        link.className = 'outline';
        link.href = `/direct/social/${encodeURIComponent(connector.target)}${location.search}`;
        const logo = (effectiveTheme() === 'dark' && connector.logoDark) || connector.logo;
        if (logo && /^https?:\/\//.test(logo)) {
          const image = document.createElement('img');
          image.src = logo;
          image.alt = '';
          link.append(image);
        }
        const label = document.createElement('span');
        label.textContent = t('social.continue', { name: connectorName(connector) });
        link.append(label);
        return link;
      })
    );
  }

  /** 取连接器在当前语言下的名称，Logto 以 { en, 'zh-CN', ... } 形式返回。 */
  function connectorName(connector) {
    const name = connector.name;
    if (typeof name === 'string') return name;
    if (!name) return connector.target;
    return (lang === 'zh' ? name['zh-CN'] || name.zh : name.en) || name.en || Object.values(name)[0] || connector.target;
  }

  /** 用户协议与隐私政策：只有 Logto 后台填了链接才显示。 */
  function renderTerms() {
    const links = [
      [state.sie.termsOfUseUrl, 'terms.terms'],
      [state.sie.privacyPolicyUrl, 'terms.privacy'],
    ]
      .filter(([url]) => typeof url === 'string' && /^https?:\/\//.test(url))
      .map(([url, key]) => {
        const link = document.createElement('a');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener';
        link.textContent = t(key);
        return link;
      });

    els.terms.hidden = links.length === 0;
    if (!links.length) return;
    const nodes = [t('terms.prefix'), links[0]];
    if (links[1]) nodes.push(t('terms.and'), links[1]);
    nodes.push(t('terms.suffix'));
    els.terms.replaceChildren(...nodes);
  }

  function showExpired() {
    state.mode = 'expired';
    document.title = t('doc.expired');
    $('expired-title').textContent = t('expired.title');
    $('expired-body').textContent = t('expired.body');
    els.viewForm.hidden = true;
    els.viewExpired.hidden = false;
  }

  /** 刷新与模式无关的固定文案：页面语言、展示区标语、工具栏。 */
  function applyStaticText() {
    document.documentElement.lang = lang === 'zh' ? 'zh-Hans' : 'en';
    $('motto').textContent = t('motto');
    $('lang-label').textContent = t('lang.label');
    $('lang-toggle').setAttribute('aria-label', t('lang.switch'));
    updateThemeToggle();
  }

  /** 切换中英文：固定文案与当前模式的表单一起重绘，并记住选择。 */
  function toggleLanguage() {
    lang = lang === 'zh' ? 'en' : 'zh';
    prefs.set('yado.lang', lang);
    applyStaticText();
    if (state.mode === 'expired') showExpired();
    else render();
  }

  /** 当前实际生效的深浅色：手动选过的优先，否则跟随系统。 */
  function effectiveTheme() {
    const chosen = document.documentElement.dataset.theme;
    if (chosen === 'light' || chosen === 'dark') return chosen;
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function updateThemeToggle() {
    $('theme-toggle').setAttribute('aria-label', t(effectiveTheme() === 'dark' ? 'theme.toLight' : 'theme.toDark'));
  }

  /** 在深浅色之间切换并记住；图标由 CSS 按 data-theme 切换。 */
  function toggleTheme() {
    const next = effectiveTheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    prefs.set('yado.theme', next);
    updateThemeToggle();
    renderSocial();
  }

  /**
   * 切换登录 / 注册，并同步地址栏，刷新后停在同一模式。
   * @param {'signIn' | 'register'} mode 目标模式。
   */
  function setMode(mode, { animate = true, updateURL = true } = {}) {
    if (state.busy) return;
    state.mode = mode;
    els.viewExpired.hidden = true;
    els.viewForm.hidden = false;
    render({ animate });
    if (updateURL && !preview) {
      history.pushState({ mode }, '', `/${mode === 'register' ? 'register' : 'sign-in'}${location.search}`);
    }
  }

  /** 登录成功：按钮里写一笔对勾，随后跳回 Logto 完成授权并返回 App。 */
  function finish(redirectTo) {
    els.submit.classList.remove('is-busy');
    els.submit.classList.add('is-done');
    els.status.textContent = t('status.done');
    const go = () => (preview?.navigate ? preview.navigate(redirectTo) : location.replace(redirectTo));
    setTimeout(go, reduceMotion() ? 0 : 320);
  }

  // MARK: - 事件

  async function onSubmit(event) {
    event.preventDefault();
    if (state.busy) return;
    clearErrors();

    const username = fields.username.input.value.trim();
    const password = fields.password.input.value;
    const problems = validate(username, password, fields.confirm.input.value);
    if (problems.length) {
      problems.forEach(([name, message]) => showFieldError(name, message));
      fields[problems[0][0]].input.focus();
      return;
    }

    setBusy(true);
    try {
      const result =
        state.mode === 'register'
          ? await registerWithUsername(username, password)
          : await signInWithPassword(signInIdentifier(username), password);
      if (!result?.redirectTo) throw new ExperienceError('unknown');
      finish(result.redirectTo);
    } catch (error) {
      setBusy(false);
      handleError(error);
    }
  }

  /** 按输入内容判断登录标识类型：开启邮箱登录且含 @ 时按邮箱，否则按用户名。 */
  function signInIdentifier(value) {
    const types = passwordIdentifiers();
    if (types.includes('email') && (value.includes('@') || !types.includes('username'))) return { type: 'email', value };
    return { type: types.includes('username') ? 'username' : types[0], value };
  }

  function bindEvents() {
    els.form.addEventListener('submit', onSubmit);

    els.switchAction.addEventListener('click', () => {
      setMode(state.mode === 'register' ? 'signIn' : 'register');
    });

    els.reveal.addEventListener('click', () => {
      setRevealed(els.reveal.getAttribute('aria-pressed') !== 'true');
    });

    $('lang-toggle').addEventListener('click', toggleLanguage);
    $('theme-toggle').addEventListener('click', toggleTheme);
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      updateThemeToggle();
      renderSocial();
    });

    // 回车时下一个输入框还空着就先跳过去，填完再提交
    const nextOf = { username: 'password', password: 'confirm' };
    Object.entries(nextOf).forEach(([name, next]) => {
      fields[name].input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || event.isComposing) return;
        const target = fields[next];
        if (!target.root.hidden && !target.input.value) {
          event.preventDefault();
          target.input.focus();
        }
      });
    });

    // 重新输入时收起该字段的错误
    Object.entries(fields).forEach(([name, field]) => {
      field.input.addEventListener('input', () => {
        if (field.root.classList.contains('is-invalid')) clearFieldError(name);
        els.formError.textContent = '';
      });
    });

    window.addEventListener('popstate', () => {
      if (state.mode !== 'expired') setMode(modeFromPath(), { updateURL: false });
    });
  }

  // MARK: - 启动

  /** 由地址决定首屏：/register 为注册，/unknown-session 为失效，其余为登录。 */
  function modeFromPath() {
    const path = location.pathname.replace(/\/+$/, '');
    if (path.endsWith('/unknown-session')) return 'expired';
    if (path.endsWith('/register')) return 'register';
    return 'signIn';
  }

  /** 首屏模式需服从 Logto 的登录模式：只开放登录时不显示注册，反之亦然。 */
  function allowedMode(mode) {
    if (mode === 'register' && !canRegister()) return 'signIn';
    if (mode === 'signIn' && !canSignIn() && canRegister()) return 'register';
    return mode;
  }

  async function start() {
    applyStaticText();
    bindEvents();

    const loginHint = query.get('login_hint');
    if (loginHint) fields.username.input.value = loginHint;

    const initial = preview?.initialMode || modeFromPath();
    if (initial === 'expired') {
      showExpired();
      return;
    }
    setMode(initial, { animate: false, updateURL: false });

    // 先按兜底配置出图，配置到达后静默刷新一次
    const [sie] = await Promise.all([loadSignInExperience(), checkSession()]);
    if (sie && state.mode !== 'expired') {
      state.sie = { ...DEFAULT_SIE, ...sie };
      const mode = allowedMode(state.mode);
      if (mode !== state.mode) setMode(mode, { animate: false });
      else render();
    }
  }

  /** 预览页用来切换状态的入口。 */
  window.YadoSignIn = {
    setMode: (mode) => (mode === 'expired' ? showExpired() : setMode(mode, { updateURL: false })),
    reset: () => {
      els.submit.classList.remove('is-done', 'is-busy');
      els.status.textContent = '';
      setBusy(false);
    },
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
