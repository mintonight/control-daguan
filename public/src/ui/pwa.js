/* 安装（PWA）、Service Worker 注册与更新提示、离线下载与自动增量自愈。 */
import { $ } from './dom.js';
import { after } from '../core/timers.js';
import { kv } from '../store/kv.js';

const IMG_RE = /img\/[A-Za-z0-9._/-]+/g;
const Q_DETAIL_RE = /^data\/questions\/(\d+)\.json$/;
const PACK_KEY = 'offline-pack';
const DETAILS_KEY = 'offline-details';

async function getOfflinePack() {
  try {
    const raw = await kv.get(PACK_KEY);
    if (!raw || typeof raw !== 'object' || !raw.enabled) return null;
    return {
      enabled: true,
      urls: Array.isArray(raw.urls) ? raw.urls.filter(u => typeof u === 'string') : [],
      updatedAt: Number(raw.updatedAt) || 0,
    };
  } catch { return null; }
}
async function saveOfflinePack(pack) {
  await kv.set(PACK_KEY, {
    enabled: !!pack.enabled,
    urls: Array.isArray(pack.urls) ? [...new Set(pack.urls)] : [],
    updatedAt: Number(pack.updatedAt) || Date.now(),
  });
}
async function getOfflineDetailCount() {
  try {
    const raw = await kv.get(DETAILS_KEY);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.keys(raw).length : 0;
  } catch { return 0; }
}
async function mergeOfflineDetails(entries) {
  if (!entries || !Object.keys(entries).length) return;
  let cur = {};
  try {
    const raw = await kv.get(DETAILS_KEY);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) cur = raw;
  } catch {}
  await kv.set(DETAILS_KEY, { ...cur, ...entries });
}
async function clearOfflineStore() {
  await Promise.all([kv.del(PACK_KEY), kv.del(DETAILS_KEY)]);
}

let deferred = null;
let hooks = { getLib: null, flush: async () => {} };
let waitingToReload = false;
let sizeLabel = '';
let registrationTask, maintenance, connecting, verifiedWorker;
let downloading = false, healing = null, healGen = 0;
let hooksReady;
const readyToHandoff = new Promise(resolve => { hooksReady = resolve; });
let shellReady = false;

function isStandalone() {
  return matchMedia('(display-mode: standalone)').matches || !!navigator.standalone;
}
function isIOSSafari() {
  const ua = navigator.userAgent || '';
  const iOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return iOS && /WebKit/.test(ua) && /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
}
function fmtBytes(n) {
  if (!n) return '0 B';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace(/\.0$/, '') + ' KB';
  return (n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '') + ' MB';
}
function updateInstallUI() {
  const installed = isStandalone();
  const canInstall = !installed && !!deferred;
  const top = $('#installTopBtn'), btn = $('#installBtn'), hint = $('#installHint'), already = $('#installedHint');
  if (top) top.hidden = !canInstall;
  if (btn) btn.hidden = !canInstall;
  if (hint) hint.hidden = installed || canInstall || !isIOSSafari();
  if (already) already.hidden = !installed;
  updateSum();
}
function updateSum() {
  const el = $('#accOfflineSum'); if (!el) return;
  const parts = [];
  if (isStandalone()) parts.push('已安装');
  else if (deferred) parts.push('可安装');
  parts.push(sizeLabel || '未下载');
  el.textContent = parts.join(' · ');
}
function deadline(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const cancel = after(ms, () => reject(new Error(message)), { idle: false });
    promise.then(value => { cancel(); resolve(value); }, error => { cancel(); reject(error); });
  });
}
function rawCall(type, payload, target, { timeout = 30000, progress } = {}) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    let cancel;
    const finish = (error, value) => {
      cancel?.(); channel.port1.close();
      if (error) reject(error); else resolve(value);
    };
    const arm = () => {
      cancel?.();
      cancel = after(timeout, () => finish(new Error(type === 'OFFLINE_HELLO' ? '离线服务未响应版本协商' : `离线操作未响应（${type}）`)), { idle: false });
    };
    channel.port1.onmessage = event => {
      if (event.data?.progress) { arm(); progress?.(event.data.progress); return; }
      if (event.data?.ok) finish(null, event.data);
      else finish(new Error(event.data?.error || '离线缓存操作失败'));
    };
    arm();
    try { target.postMessage({ type, ...payload }, [channel.port2]); }
    catch (error) { finish(error); }
  });
}
async function compatible(worker) {
  if (!worker || worker.state === 'redundant') return false;
  try { return (await rawCall('OFFLINE_HELLO', {}, worker, { timeout: 2000 })).protocol === 2; }
  catch { return false; }
}
function waitForWorker(reg, previous) {
  return new Promise((resolve, reject) => {
    const watched = new Set();
    const stop = () => {
      cancel(); reg.removeEventListener('updatefound', changed);
      navigator.serviceWorker.removeEventListener('controllerchange', changed);
      watched.forEach(worker => worker.removeEventListener('statechange', changed));
    };
    const changed = () => {
      const worker = reg.installing || reg.waiting || reg.active;
      if (!worker || worker === previous) {
        if ([...watched].some(item => item.state === 'redundant')) { stop(); reject(new Error('新版离线服务安装失败，旧缓存已保留，请检查网络后重试')); }
        return;
      }
      if (!watched.has(worker)) { watched.add(worker); worker.addEventListener('statechange', changed); }
      if (['installed', 'activating', 'activated'].includes(worker.state)) { stop(); resolve(worker); }
      else if (worker.state === 'redundant') { stop(); reject(new Error('新版离线服务安装失败，旧缓存已保留，请联网重试')); }
    };
    const cancel = after(30000, () => { stop(); reject(new Error('新版离线服务尚未安装完成，请保持联网后重试')); }, { idle: false });
    reg.addEventListener('updatefound', changed);
    navigator.serviceWorker.addEventListener('controllerchange', changed);
    changed();
  });
}
async function connectWorker() {
  if (!registrationTask) throw new Error('浏览器不支持离线功能');
  const reg = await deadline(registrationTask, 20000, '离线服务注册未完成，请联网重试');
  const previous = navigator.serviceWorker.controller;
  if (await compatible(previous)) return previous;
  setProg(previous ? '正在升级旧版离线服务，已有缓存和学习记录将保留…' : '正在等待离线服务安装与核验…');
  if (!reg.installing && !await compatible(reg.waiting)) {
    try { await deadline(reg.update(), 20000, '离线服务更新连接超时'); }
    catch (error) { throw new Error(`无法更新旧版离线服务：${error.message}。请保持联网重试`); }
  }
  const worker = await waitForWorker(reg, previous);
  if (!await compatible(worker)) throw new Error('等待中的离线服务版本过旧，请联网完成应用更新后重试');
  if (previous) { await readyToHandoff; await hooks.flush(); }
  const controlled = new Promise((resolve, reject) => {
    const changed = () => { if (navigator.serviceWorker.controller === worker) { cleanup(); resolve(); } };
    const cancel = after(20000, () => { cleanup(); reject(new Error('新版离线服务未接管页面，请重新打开应用')); }, { idle: false });
    const cleanup = () => { cancel(); navigator.serviceWorker.removeEventListener('controllerchange', changed); };
    navigator.serviceWorker.addEventListener('controllerchange', changed);
    changed();
  });
  worker.postMessage({ type: 'SKIP_WAITING' });
  await controlled;
  if (!await compatible(navigator.serviceWorker.controller)) throw new Error('离线服务接管后版本校验失败');
  return navigator.serviceWorker.controller;
}
async function controlledWorker() {
  if (verifiedWorker && verifiedWorker === navigator.serviceWorker.controller && verifiedWorker.state === 'activated') return verifiedWorker;
  if (!connecting) connecting = connectWorker().then(worker => { verifiedWorker = worker; return worker; }).finally(() => { connecting = null; });
  return connecting;
}
async function workerCall(type, payload = {}, worker, progress) {
  const target = worker || await controlledWorker();
  try { return await rawCall(type, payload, target, { progress }); }
  catch (error) {
    if (target !== navigator.serviceWorker.controller || target.state === 'redundant') {
      verifiedWorker = null;
      return rawCall(type, payload, await controlledWorker(), { progress });
    }
    throw error;
  }
}

function requestPersist() {
  navigator.storage?.persist?.().then(() => showHealth(shellReady)).catch(() => {});
}
async function storageLabel() {
  try { return await deadline(Promise.resolve(navigator.storage?.persisted?.()), 2000, '存储保护状态未知') ? '已获持久存储保护' : '浏览器仍可能回收缓存'; }
  catch { return '存储保护状态未知'; }
}
async function showHealth(ready, error = '') {
  shellReady = ready;
  const el = $('#offlineHealth');
  if (el) el.textContent = `${ready ? '离线入口：已核验' : '离线入口：未就绪'} · ${error || await storageLabel()}`;
}
function expectedOfflineUrls(lib, pack) {
  const urls = new Set();
  if (lib && lib.questions) {
    collectFrom(lib, urls);
    lib.questions.forEach(q => urls.add(`data/questions/${q.id}.json`));
  }
  if (pack && Array.isArray(pack.urls)) {
    pack.urls.forEach(u => {
      if (typeof u === 'string' && (u.startsWith('data/questions/') || u.startsWith('img/'))) urls.add(u);
    });
  }
  return [...urls];
}
async function refreshSize(status) {
  try {
    status = status || await workerCall('OFFLINE_STATUS');
    const [pack, detailCount] = await Promise.all([getOfflinePack(), getOfflineDetailCount()]);
    const lib = hooks.getLib && hooks.getLib();
    let text;
    if (pack?.enabled) {
      const expected = expectedOfflineUrls(lib, pack);
      let missingCount = 0;
      if (expected.length) {
        try { missingCount = (await workerCall('VERIFY_RUNTIME', { urls: expected })).missing.length; }
        catch { missingCount = Math.max(0, expected.length - status.files); }
      }
      if (missingCount === 0) {
        sizeLabel = '已就绪';
        text = `离线缓存：已完整缓存（${status.files} 个文件${detailCount ? `，${detailCount} 题解析已备份至 IndexedDB` : ''}）`;
      } else if (healing) {
        sizeLabel = '补齐中';
        text = `离线缓存：正在自动补齐缺失的 ${missingCount} 个文件…`;
      } else {
        sizeLabel = `缺 ${missingCount} 项`;
        text = `离线缓存：缓存缺失（缺 ${missingCount} 项，联网打开将自动补齐${detailCount ? `；${detailCount} 题文字解析可离线查看` : ''}）`;
      }
    } else {
      sizeLabel = status.files ? (status.bytes ? fmtBytes(status.bytes) : `${status.files} 个文件`) : '未下载';
      text = status.files ? `离线缓存：${sizeLabel}` : '离线缓存：未下载';
    }
    const el = $('#offlineSize');
    if (el) el.textContent = text;
    const clear = $('#offlineClearBtn');
    if (clear) clear.disabled = !status.files && !pack?.enabled && !detailCount;
    await showHealth(status.shellReady);
  } catch (error) {
    sizeLabel = '状态未知';
    const el = $('#offlineSize'); if (el) el.textContent = '离线缓存：状态未知（已有缓存未清除）';
    await showHealth(false, error.message);
  }
  updateSum();
}
function healOffline(worker) {
  if (downloading || healing || navigator.onLine === false) return healing || Promise.resolve();
  const gen = healGen;
  healing = (async () => {
    const pack = await getOfflinePack();
    const lib = hooks.getLib && hooks.getLib();
    if (!pack?.enabled || !lib?.questions || gen !== healGen) return;
    if (isStandalone()) {
      try { if (!(await navigator.storage?.persisted?.())) requestPersist(); } catch {}
    }
    const target = worker || await controlledWorker();
    const expected = expectedOfflineUrls(lib, pack);
    if (!expected.length || gen !== healGen) return;
    const { missing } = await workerCall('VERIFY_RUNTIME', { urls: expected }, target);
    if (!missing.length || gen !== healGen) return;
    const seen = new Set(expected), extra = [], detailMap = {};
    const fetchOne = async url => {
      if (gen !== healGen || navigator.onLine === false) return;
      try {
        const result = await workerCall('CACHE_RUNTIME', { url }, target);
        if (result.json) {
          const qm = Q_DETAIL_RE.exec(url);
          if (qm) detailMap[qm[1]] = result.json;
          const more = new Set(); collectFrom(result.json, more);
          more.forEach(path => { if (!seen.has(path)) { seen.add(path); extra.push(path); } });
        }
      } catch {}
    };
    await mapPool(missing, 4, fetchOne);
    if (gen !== healGen) return;
    if (extra.length) {
      const extraMissing = (await workerCall('VERIFY_RUNTIME', { urls: extra }, target)).missing;
      await mapPool(extraMissing, 4, fetchOne);
    }
    if (gen !== healGen) return;
    await mergeOfflineDetails(detailMap);
    await saveOfflinePack({ enabled: true, urls: [...seen], updatedAt: Date.now() });
  })().catch(() => {}).finally(() => {
    healing = null;
    if (!downloading && gen === healGen) refreshSize();
  });
  return healing;
}
function maintainOffline() {
  if (!maintenance) maintenance = workerCall('ENSURE_OFFLINE').then(async status => {
    await refreshSize(status);
    await healOffline();
  }).catch(async error => {
    await showHealth(false, error.message);
    // Old assets may no longer be on the server; a new complete worker can replace them.
    registrationTask?.then(reg => reg.update()).catch(() => {});
  }).finally(() => { maintenance = null; });
  return maintenance;
}

async function promptInstall() {
  if (!deferred || !deferred.prompt) return;
  const ev = deferred;
  deferred = null;
  updateInstallUI();
  try { await ev.prompt(); await ev.userChoice; } catch {}
}

function showUpdateToast() {
  const el = $('#updateToast');
  if (el) el.hidden = false;
}

async function applyUpdate() {
  try { await hooks.flush(); } catch (error) { setProg(`更新前保存失败：${error.message}，已暂停更新`); return; }
  waitingToReload = true;
  const reg = await navigator.serviceWorker.getRegistration();
  if (reg && reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' });
  else location.reload();
}

function collectFrom(obj, into) {
  if (typeof obj === 'string') {
    const m = obj.match(IMG_RE);
    if (m) m.forEach(u => into.add(u));
  } else if (Array.isArray(obj)) obj.forEach(v => collectFrom(v, into));
  else if (obj && typeof obj === 'object') Object.values(obj).forEach(v => collectFrom(v, into));
}

async function mapPool(items, limit, fn) {
  const q = items.slice();
  const workers = Array.from({ length: Math.min(limit, q.length) || 0 }, async () => {
    while (q.length) {
      const item = q.shift();
      await fn(item);
    }
  });
  await Promise.all(workers);
}

async function downloadAll() {
  const lib = hooks.getLib && hooks.getLib();
  if (!lib || !lib.questions) { setProg('题库尚未加载完成，请稍后再试。'); return; }
  healGen++;
  downloading = true;
  // Ask only after the user's explicit offline-download gesture, never at startup.
  requestPersist();
  const btn = $('#offlineDlBtn'), bar = $('#offlineBar'), wrap = $('#offlineProg'), text = $('#offlineProgText');
  if (btn) btn.disabled = true;
  if (wrap) wrap.hidden = false;
  setProg('正在核验离线入口…');
  try {
    const worker = await controlledWorker();
    const status = await workerCall('ENSURE_OFFLINE', {}, worker, progress => setProg(`正在修复离线入口 ${progress.done} / ${progress.total}：${progress.url}`));
    if (!status.shellReady) throw new Error('离线入口不完整，请先完成应用更新');
    const urls = new Set();
    collectFrom(lib, urls);
    lib.questions.forEach(q => urls.add(`data/questions/${q.id}.json`));
    const list = [...urls], seen = new Set(list), extra = [], failed = [], detailMap = {};
    let done = 0, total = list.length;
    const tick = () => {
      if (bar) bar.style.width = Math.min(100, Math.round(done / total * 100)) + '%';
      if (text) text.textContent = `正在下载并核验 ${done} / ${total}${failed.length ? `（失败 ${failed.length}）` : ''}`;
    };
    const download = async url => {
      try {
        const result = await workerCall('CACHE_RUNTIME', { url }, worker);
        if (result.json) {
          const qm = Q_DETAIL_RE.exec(url);
          if (qm) detailMap[qm[1]] = result.json;
          const more = new Set(); collectFrom(result.json, more);
          more.forEach(path => { if (!seen.has(path)) { seen.add(path); extra.push(path); } });
        }
      } catch (error) { failed.push(`${url}：${error.message}`); }
      done++; tick();
    };
    tick();
    await mapPool(list, 6, download);
    total += extra.length; tick();
    await mapPool(extra, 6, download);
    await mergeOfflineDetails(detailMap).catch(() => {});
    const verified = await workerCall('VERIFY_RUNTIME', { urls: [...seen] }, worker);
    if (!verified.missing.length && !failed.length && status.shellReady) {
      await saveOfflinePack({ enabled: true, urls: [...seen], updatedAt: Date.now() }).catch(() => {});
    }
    await refreshSize();
    if (verified.missing.length) throw new Error(`${failed.length ? failed[0] + '；' : ''}最终核验发现 ${verified.missing.length} 个文件缺失，请联网重试`);
    if (!shellReady) throw new Error('入口核验失败，尚不能保证离线使用');
    if (text) text.textContent = failed.length ? `下载未完成：${failed.length} 个文件失败，已有缓存已保留。可联网重试。${failed[0]}` : `已全部缓存并逐项核验（${total} 个文件）。`;
    if (bar) bar.style.width = `${Math.round((total - failed.length) / total * 100)}%`;
  } catch (error) {
    if (verifiedWorker && verifiedWorker === navigator.serviceWorker.controller) await refreshSize();
    setProg(`离线下载失败：${error.message}。已有缓存和学习记录未清除。`);
    await showHealth(shellReady, error.message);
  } finally { downloading = false; if (btn) btn.disabled = false; }
}

function setProg(msg) {
  const wrap = $('#offlineProg'), text = $('#offlineProgText');
  if (wrap) wrap.hidden = false;
  if (text) text.textContent = msg;
}

async function clearRuntime() {
  healGen++;
  await clearOfflineStore();
  await refreshSize(await workerCall('CLEAR_RUNTIME'));
  const bar = $('#offlineBar'), text = $('#offlineProgText'), wrap = $('#offlineProg');
  if (bar) bar.style.width = '0%';
  if (wrap) wrap.hidden = true;
  if (text) text.textContent = '';
}

function bindUI() {
  $('#installTopBtn')?.addEventListener('click', promptInstall);
  $('#installBtn')?.addEventListener('click', promptInstall);
  $('#updateToast')?.addEventListener('click', applyUpdate);
  $('#offlineDlBtn')?.addEventListener('click', downloadAll);
  $('#acc-offline-btn')?.addEventListener('click', () => { refreshSize(); });
  $('#offlineClearBtn')?.addEventListener('click', () => {
    $('#offlineClearBtn').hidden = true;
    $('#offlineClearConfirm').hidden = false;
  });
  $('#offlineClearNo')?.addEventListener('click', () => {
    $('#offlineClearConfirm').hidden = true;
    $('#offlineClearBtn').hidden = false;
  });
  $('#offlineClearYes')?.addEventListener('click', async () => {
    try { await clearRuntime(); } catch (error) { setProg(`清除失败：${error.message}`); }
    $('#offlineClearConfirm').hidden = true;
    $('#offlineClearBtn').hidden = false;
  });
}

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  const onInstalled = w => {
    if (!w) return;
    w.addEventListener('statechange', () => {
      if (w.state !== 'installed') return;
      if (navigator.serviceWorker.controller) showUpdateToast();
      else w.postMessage({ type: 'SKIP_WAITING' });
    });
  };
  registrationTask = navigator.serviceWorker.register('sw.js', { scope: './' }).then(reg => {
    if (reg.waiting) {
      if (navigator.serviceWorker.controller) showUpdateToast();
      else reg.waiting.postMessage({ type: 'SKIP_WAITING' });
    }
    onInstalled(reg.installing);
    reg.addEventListener('updatefound', () => onInstalled(reg.installing));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') { reg.update().catch(() => {}); maintainOffline(); }
    });
    return reg;
  });
  registrationTask.catch(error => showHealth(false, `注册失败：${error.message}`));
  addEventListener('online', maintainOffline);
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    verifiedWorker = null;
    const banner = $('#updateToast'); if (banner) banner.hidden = true;
    if (waitingToReload) location.reload();
    else maintainOffline();
  });
}

window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  deferred = e;
  updateInstallUI();
});
window.addEventListener('appinstalled', () => {
  deferred = null;
  updateInstallUI();
  requestPersist();
});
try {
  matchMedia('(display-mode: standalone)').addEventListener('change', updateInstallUI);
} catch {}

bindUI();
updateInstallUI();
registerSW();
refreshSize();

/** getLib()：当前题库（离线下载用）；flush()：更新前先把未保存的笔记写入 */
export function startPWA(opts) {
  if (opts) Object.assign(hooks, opts);
  hooksReady();
  maintainOffline();
}
