const $ = (s) => document.querySelector(s);

const RELOAD_SVG =
  '<svg viewBox="0 0 24 24" class="ico"><path d="M20 11a8 8 0 0 0-14.9-3M4 4v4h4M4 13a8 8 0 0 0 14.9 3M20 20v-4h-4"/></svg>';

const send = (msg) => chrome.runtime.sendMessage(msg);

let order = null; // 並び順はポップアップを開いた時点で決め、操作中は動かさない
let detailId = null;

async function load() {
  const { targets = {}, interval = 1, enabled = false, excludes = [], hidden = [], volume = 50 } =
    await chrome.storage.local.get(['targets', 'interval', 'enabled', 'excludes', 'hidden', 'volume']);
  return { targets, interval, enabled, excludes, hidden, volume };
}

async function saveTargets(mutator) {
  const { targets } = await load();
  mutator(targets);
  await chrome.storage.local.set({ targets });
}

async function runtimeErrors(ids) {
  const data = await chrome.storage.local.get(ids.map((id) => `errors:${id}`));
  return Object.fromEntries(ids.map((id) => [id, data[`errors:${id}`] || []]));
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, className, onClick) {
  const b = el('button', className, label);
  b.addEventListener('click', onClick);
  return b;
}

const fmt = (ts) => (ts ? new Date(ts).toLocaleString() : '-');

function iconUrl(ext) {
  const icons = [...(ext.icons || [])].sort((a, b) => a.size - b.size);
  const best = icons.find((i) => i.size >= 48) || icons[icons.length - 1];
  return best ? best.url : 'asset/Icon/icon128.png';
}

// 中央省略: 先頭側は幅に合わせて省略し、末尾は常に表示する
function nameNode(name) {
  const node = el('div', 'name');
  const tail = name.length > 10 ? 7 : 0;
  node.append(el('span', 'head', tail ? name.slice(0, -tail) : name));
  if (tail) node.append(el('span', 'tail', name.slice(-tail)));
  node.title = name;
  return node;
}

async function removeTarget(id) {
  await saveTargets((tg) => delete tg[id]);
  await chrome.storage.local.remove([`files:${id}`, `errors:${id}`]);
}

async function toggleTarget(ext, checked) {
  if (!checked) return removeTarget(ext.id);
  const r = await send({ type: 'detectPath', id: ext.id });
  const path = (r && r.path) || '';
  const error = path ? '' : 'パス自動取得に失敗: ' + ((r && (r.reason || r.error)) || '不明');
  await saveTargets((tg) => (tg[ext.id] = { path, error }));
  if (path) await send({ type: 'checkNow', id: ext.id }); // 基準を記録
  else showDetail(ext.id); // パスの手入力へ
}

async function setHidden(id, hide) {
  const { hidden } = await load();
  const next = hidden.filter((h) => h !== id);
  if (hide) {
    next.push(id);
    await removeTarget(id);
  }
  await chrome.storage.local.set({ hidden: next });
}

function card(ext, target, enabled, errors) {
  const box = el('div', 'card' + (target ? '' : ' off'));
  box.tabIndex = 0;
  box.addEventListener('click', (ev) => {
    if (!ev.target.closest('input, button')) showDetail(ext.id);
  });
  box.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && ev.target === box) showDetail(ext.id);
  });

  const check = el('input', 'check');
  check.type = 'checkbox';
  check.checked = !!target;
  check.setAttribute('aria-label', `${ext.name}を監視`);
  check.addEventListener('change', async () => {
    check.disabled = true;
    await toggleTarget(ext, check.checked);
    render();
  });

  const icon = el('img', 'addon-icon');
  icon.src = iconUrl(ext);
  icon.alt = '';

  const reload = button('', 'reload', async () => {
    reload.disabled = true;
    await send({ type: 'reloadNow', id: ext.id });
    render();
  });
  reload.innerHTML = RELOAD_SVG;
  reload.title = ext.enabled ? '今すぐリロード' : '無効のためリロードできません';
  reload.disabled = !ext.enabled;

  let status = ['none', '未監視'];
  if (target) {
    status = ['ok', '監視中'];
    if (target.error || errors.length) status = ['err', 'エラー'];
    else if (!ext.enabled) status = ['stop', '無効'];
    else if (!enabled) status = ['stop', '停止中'];
  }
  const row = el('div', 'row');
  row.append(el('span', '', `v${ext.version}`), el('span', `pill ${status[0]}`, status[1]));

  box.append(check, icon, reload, nameNode(ext.name), row);
  return box;
}

// ---- 詳細(最後の変更・リロード内容) ----

function showDetail(id) {
  detailId = id;
  render();
}

function detailNodes(ext, target, errors) {
  const nodes = [el('h2', '', ext.name), el('div', 'meta', `v${ext.version}`)];

  if (target) {
    nodes.push(el('div', 'meta', `パス: ${target.path || '-'}`));
    nodes.push(el('div', 'meta', `最終確認: ${fmt(target.lastChecked)}`));

    if (target.error) {
      const input = el('input', 'path');
      input.type = 'text';
      input.placeholder = String.raw`フォルダのパス 例: D:\ChromeAddon\MyAddon`;
      input.value = target.path || '';
      input.addEventListener('change', async () => {
        await saveTargets((tg) => {
          if (tg[ext.id]) {
            Object.assign(tg[ext.id], { path: input.value.trim().replace(/^"|"$/g, ''), fingerprint: '', error: '' });
          }
        });
        input.blur();
        await send({ type: 'checkNow', id: ext.id });
      });
      nodes.push(el('h3', '', 'エラー'), el('div', 'error', target.error), input);
    }

    if (errors.length) {
      const list = el('ul');
      list.append(...errors.map((e) => el('li', 'error', `${fmt(e.at)} ${e.message}`)));
      nodes.push(el('h3', '', '実行時エラー'), list);
    }

    const last = target.lastEvent;
    nodes.push(el('h3', '', '最後のリロード'));
    nodes.push(el('div', '', last ? `${fmt(last.at)}(${last.kind})` : 'まだリロードしていません'));
    if (last) {
      nodes.push(el('h3', '', `変更ファイル(${last.total}件)`));
      const list = el('ul');
      list.append(...last.files.map((f) => el('li', '', `[${f.type}] ${f.path}`)));
      if (last.total > last.files.length) list.append(el('li', 'meta', `ほか ${last.total - last.files.length} 件`));
      if (!last.total) list.append(el('li', 'meta', 'ファイルの変更はありません'));
      nodes.push(list);
    }
  } else {
    nodes.push(el('div', 'meta', '未監視です。カードのチェックを入れると監視します。'));
  }

  const actions = el('div', 'actions');
  const reload = button('リロード', 'small', async () => {
    reload.disabled = true;
    await send({ type: 'reloadNow', id: ext.id });
    render();
  });
  reload.disabled = !ext.enabled;
  actions.append(reload);

  actions.append(button('開発完了として除外', 'small', async () => {
    $('#detail').close();
    await setHidden(ext.id, true);
  }));

  const copy = button('エラー通知コードをコピー', 'small', async () => {
    const code = await (await fetch('report-error.js')).text();
    await navigator.clipboard.writeText(code.replace('__RELOADER_ID__', chrome.runtime.id));
    copy.textContent = 'コピーしました';
  });
  copy.title = 'このコードを report-error.js として対象アドオンに組み込むと、実行時エラーを通知します';
  actions.append(copy, button('閉じる', 'small close', () => $('#detail').close()));
  nodes.push(actions);
  return nodes;
}

// ---- 描画 ----

let renderSeq = 0;

async function render() {
  const seq = ++renderSeq;
  const { targets, interval, enabled, excludes, hidden, volume } = await load();
  const all = (await chrome.management.getAll()).filter(
    (e) => e.type === 'extension' && e.id !== chrome.runtime.id
  );
  const errors = await runtimeErrors(Object.keys(targets));
  if (seq !== renderSeq) return; // 後から呼ばれた描画を優先

  if (document.activeElement !== $('#interval')) $('#interval').value = interval;
  if (document.activeElement !== $('#excludes')) $('#excludes').value = excludes.join('\n');
  $('#enabled').checked = enabled;
  if (document.activeElement !== $('#volume')) showVolume(($('#volume').value = volume));
  $('#list').classList.toggle('paused', !enabled);

  // 開発版(unpacked)と登録済みのうち、除外していないものを表示
  const exts = all.filter((e) => !hidden.includes(e.id) && (targets[e.id] || e.installType === 'development'));
  if (!order) {
    // 監視中を上に、それぞれ名前順
    order = [...exts]
      .sort((a, b) => !!targets[b.id] - !!targets[a.id] || a.name.localeCompare(b.name))
      .map((e) => e.id);
  }
  for (const e of exts) if (!order.includes(e.id)) order.push(e.id);
  exts.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  $('#count').textContent = exts.length;

  $('#list').replaceChildren(
    ...(exts.length
      ? exts.map((e) => card(e, targets[e.id], enabled, errors[e.id] || []))
      : [el('div', 'empty', '表示できるアドオンがありません')])
  );

  const hiddenExts = all.filter((e) => hidden.includes(e.id));
  $('#hidden').replaceChildren(
    ...(hiddenExts.length
      ? hiddenExts.map((e) => {
          const item = el('div', 'hidden-item');
          item.append(el('span', '', e.name), button('戻す', 'small', () => setHidden(e.id, false)));
          return item;
        })
      : [el('div', 'hint', 'なし(カードを押して「開発完了として除外」)')])
  );

  const dialog = $('#detail');
  const ext = all.find((e) => e.id === detailId);
  if (!ext) return;
  // パス入力中は作り直さない
  if (!document.activeElement?.classList.contains('path')) {
    dialog.replaceChildren(...detailNodes(ext, targets[ext.id], errors[ext.id] || []));
  }
  if (!dialog.open) dialog.showModal();
}

$('#detail').addEventListener('close', () => { detailId = null; });

$('#interval').addEventListener('change', async (ev) => {
  const v = Math.max(0.5, Number(ev.target.value) || 1);
  ev.target.value = v;
  await chrome.storage.local.set({ interval: v });
  await send({ type: 'reschedule' });
});

const showVolume = (v) => { $('#volumeValue').textContent = `${v}%`; };

$('#volume').addEventListener('input', (ev) => showVolume(ev.target.value));
// 指を離したら保存して、その音量で試し鳴らし
$('#volume').addEventListener('change', async (ev) => {
  await chrome.storage.local.set({ volume: Number(ev.target.value) });
  await send({ type: 'testSound' });
});

$('#enabled').addEventListener('change', async (ev) => {
  const enabled = ev.target.checked;
  await chrome.storage.local.set({ enabled });
  await send({ type: 'reschedule' });
  if (enabled) await send({ type: 'checkNow' });
});

$('#excludes').addEventListener('input', async (ev) => {
  const excludes = ev.target.value.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
  await chrome.storage.local.set({ excludes });
});

$('#checkNow').addEventListener('click', async () => {
  $('#checkNow').disabled = true;
  await send({ type: 'checkNow' });
  $('#checkNow').disabled = false;
  render();
});

chrome.storage.onChanged.addListener(render);
chrome.management.onEnabled.addListener(render);
chrome.management.onDisabled.addListener(render);

render();
