// Addon Reloader - background service worker
// 登録されたアドオンのみ、フォルダ内のファイル(名前・サイズ・更新日時)の変化を検出してリロードする。
// file:// の読み取りは offscreen document(offscreen.js)に任せる。

const ALARM = 'addon-reloader-check';

async function getSettings() {
  const { interval = 1, enabled = false, excludes = [] } =
    await chrome.storage.local.get(['interval', 'enabled', 'excludes']);
  return { interval: Math.max(0.5, Number(interval) || 1), enabled, excludes };
}

// ONのときだけ定期確認を動かす
async function schedule() {
  const { interval, enabled } = await getSettings();
  await chrome.alarms.clear(ALARM);
  if (enabled) chrome.alarms.create(ALARM, { periodInMinutes: interval });
}

chrome.runtime.onInstalled.addListener(schedule);
chrome.runtime.onStartup.addListener(schedule);
chrome.alarms.onAlarm.addListener(async (a) => {
  if (a.name === ALARM && (await getSettings()).enabled) checkAll();
});

const HANDLERS = {
  checkNow: (msg) => checkAll(msg.id),
  reloadNow: (msg) => manualReload(msg.id),
  reschedule: () => schedule(),
  testSound: () => playSound(),
  detectPath: (msg) => detectPath(msg.id),
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const h = HANDLERS[msg.type];
  if (msg.target || !h) return false; // offscreen宛て・未知のメッセージは無視
  h(msg)
    .then((r) => sendResponse({ ok: true, ...(r || {}) }))
    .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true;
});

// ---- offscreen document ----

let creating;
async function ensureOffscreen() {
  const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (ctx.length) return;
  if (!creating) {
    creating = chrome.offscreen
      .createDocument({
        url: 'offscreen.html',
        reasons: ['DOM_PARSER', 'AUDIO_PLAYBACK'],
        justification: 'file:// のフォルダ一覧を読み取って更新を検出し、エラー音を鳴らすため',
      })
      .finally(() => { creating = null; });
  }
  await creating;
}

async function callOffscreen(payload) {
  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({ target: 'offscreen', ...payload });
  if (!res) throw new Error('offscreen documentから応答がありません');
  return res;
}

async function request(payload) {
  const r = await callOffscreen(payload);
  if (!r.ok) throw new Error(r.error);
  return r;
}

async function detectPath(id) {
  const r = await callOffscreen({ type: 'detectPath', id });
  return { path: r.path || '', reason: r.reason || r.error || '' };
}

// ---- 通知 ----

// エラー通知。通知の表示とエラー音は、片方が失敗しても他方は行う
function notify(title, message) {
  chrome.notifications
    .create({
      type: 'basic',
      iconUrl: 'asset/Icon/icon128.png',
      title,
      message: message.slice(0, 300),
    })
    .catch((e) => console.warn('通知を表示できません', e));
  playSound().catch((e) => console.warn('エラー音を再生できません', e));
}

// 音量(0〜100)は offscreen document から storage を読めないので、ここで渡す
async function playSound() {
  const { volume = 50 } = await chrome.storage.local.get('volume');
  await request({ type: 'playSound', volume: volume / 100 });
}

async function addonName(id) {
  try { return (await chrome.management.get(id)).name; } catch { return id; }
}

// 1回の操作で console.error と例外が続くことがあるので、1秒分をまとめて1件の通知にする
const pendingErrors = new Map();

function notifyRuntimeError(id, message) {
  const pending = pendingErrors.get(id);
  if (pending) {
    pending.count++;
    return;
  }
  const entry = { message, count: 1 };
  pendingErrors.set(id, entry);
  setTimeout(async () => {
    pendingErrors.delete(id);
    const more = entry.count > 1 ? `(ほか ${entry.count - 1} 件)` : '';
    notify(`${await addonName(id)} でエラー`, entry.message.slice(0, 250) + more);
  }, 1000);
}

// 監視中アドオンに組み込んだ report-error.js から実行時エラーを受け取る
let errorQueue = Promise.resolve();
chrome.runtime.onMessageExternal.addListener((msg, sender) => {
  if (msg?.type !== 'addon-error' || !sender.id) return;
  errorQueue = errorQueue.then(async () => {
    const { targets = {} } = await chrome.storage.local.get('targets');
    if (!targets[sender.id]) return; // 監視中のものだけ
    const key = `errors:${sender.id}`;
    const list = (await chrome.storage.local.get(key))[key] || [];
    const message = String(msg.message || '不明なエラー').slice(0, 500);
    const now = Date.now();
    // 同じエラーの連発は1分間まとめる
    if (list.some((e) => e.message === message && now - e.at < 60000)) return;
    await chrome.storage.local.set({ [key]: [{ at: now, message }, ...list].slice(0, 10) });
    notifyRuntimeError(sender.id, message);
  }).catch((e) => console.warn(e));
});

// ---- リロード ----

// ユーザーが無効にしているアドオンは、勝手に有効化しないようリロードしない
async function reloadExtension(id) {
  if (!(await chrome.management.get(id)).enabled) return false;
  await chrome.storage.local.remove(`errors:${id}`);
  await chrome.management.setEnabled(id, false);
  await chrome.management.setEnabled(id, true);
  return true;
}

// 前回の一覧との差分
function diffFiles(before, after) {
  if (!before) return [];
  const changes = [];
  for (const [path, sig] of Object.entries(after)) {
    if (!(path in before)) changes.push({ type: '追加', path });
    else if (before[path] !== sig) changes.push({ type: '変更', path });
  }
  for (const path of Object.keys(before)) {
    if (!(path in after)) changes.push({ type: '削除', path });
  }
  return changes;
}

const makeEvent = (kind, changes) => ({
  at: Date.now(),
  kind,
  files: changes.slice(0, 50),
  total: changes.length,
});

const excludeKeyOf = (excludes) => 'v2:' + JSON.stringify(excludes);

async function manualReload(id) {
  if (!(await reloadExtension(id))) return;
  const { targets = {} } = await chrome.storage.local.get('targets');
  const t = targets[id];
  if (!t) return;
  let changes = [];
  try {
    const { excludes } = await getSettings();
    const scan = await request({ type: 'fingerprint', path: t.path, excludes });
    const key = `files:${id}`;
    changes = diffFiles((await chrome.storage.local.get(key))[key], scan.files);
    await chrome.storage.local.set({ [key]: scan.files });
    Object.assign(t, { fingerprint: scan.fp, excludeKey: excludeKeyOf(excludes), error: '' });
  } catch (e) {
    t.error = String((e && e.message) || e);
  }
  t.lastReload = Date.now();
  t.lastEvent = makeEvent('手動', changes);
  await chrome.storage.local.set({ targets });
}

// ---- 確認 ----

let queue = Promise.resolve();

// 同時実行しないよう順番に処理する。onlyId を指定するとそのアドオンだけ確認
function checkAll(onlyId) {
  queue = queue.then(() => runCheck(onlyId)).catch((e) => console.warn(e));
  return queue;
}

async function runCheck(onlyId) {
  const { excludes } = await getSettings();
  const excludeKey = excludeKeyOf(excludes);
  const { targets = {} } = await chrome.storage.local.get('targets');

  for (const [id, t] of Object.entries(targets)) {
    if (onlyId && id !== onlyId) continue;
    const originalPath = t.path;
    const previousError = t.error;
    const filesKey = `files:${id}`;
    let newFiles;
    t.lastChecked = Date.now();
    try {
      if (!t.path) {
        const r = await detectPath(id);
        if (!r.path) throw new Error('パス自動取得に失敗: ' + (r.reason || '不明'));
        t.path = r.path;
      }
      // 除外指定が変わったら基準を取り直す
      if (t.excludeKey !== excludeKey) t.fingerprint = '';
      const old = (await chrome.storage.local.get(filesKey))[filesKey];
      let scan = await request({ type: 'fingerprint', path: t.path, excludes });
      if (t.fingerprint && scan.fp !== t.fingerprint) {
        // 書き込み途中を避けるため少し待って再取得してからリロード
        await new Promise((r) => setTimeout(r, 1000));
        scan = await request({ type: 'fingerprint', path: t.path, excludes });
        // 壊れた状態ではリロードせず、基準も進めない(直れば次回リロード)
        const { problems } = await request({ type: 'validate', path: t.path });
        if (problems.length) throw new Error(problems.join(' / '));
        if (await reloadExtension(id)) {
          t.lastReload = Date.now();
          t.lastEvent = makeEvent('自動', diffFiles(old, scan.files));
        }
      }
      t.fingerprint = scan.fp;
      t.excludeKey = excludeKey;
      t.error = '';
      newFiles = scan.files;
    } catch (e) {
      t.error = String((e && e.message) || e);
    }
    // 実行中にユーザーが登録を変更した場合を考慮し、最新の状態へ1件ずつマージ
    const latest = (await chrome.storage.local.get('targets')).targets || {};
    if (latest[id] && latest[id].path === originalPath) {
      latest[id] = t;
      await chrome.storage.local.set({ targets: latest, ...(newFiles && { [filesKey]: newFiles }) });
      // 同じエラーを毎回通知しない
      if (t.error && t.error !== previousError) notify(`${await addonName(id)} でエラー`, t.error);
    }
  }
}
