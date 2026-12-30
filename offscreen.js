// file:// の読み取りとエラー音の再生を担当する offscreen document。
// Service Worker では file:// の読み込みが拒否されることがあるため、拡張機能ページ側で行う。
// (offscreen documentで使えるのは chrome.runtime のみ)

const MAX_ENTRIES = 5000;
const IGNORE_DIRS = new Set(['node_modules', '.git', '.claude', '_metadata']);

const errorSound = new Audio('asset/mp3/error.mp3');

async function playSound(volume) {
  errorSound.volume = Math.min(1, Math.max(0, volume));
  errorSound.currentTime = 0; // 続けて起きたら最初から鳴らし直す
  await errorSound.play();
  return {};
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target !== 'offscreen') return false;
  (async () => {
    if (msg.type === 'fingerprint') return await fingerprint(msg.path, msg.excludes);
    if (msg.type === 'validate') return { problems: await validate(msg.path) };
    if (msg.type === 'detectPath') return await detectPath(msg.id);
    if (msg.type === 'playSound') return await playSound(msg.volume);
    throw new Error('unknown message');
  })()
    .then((r) => sendResponse({ ok: true, ...r }))
    .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true;
});

// ---- ディレクトリ一覧 ----

function toFileUrl(path) {
  let p = path.trim().replace(/\\/g, '/');
  if (!p.endsWith('/')) p += '/';
  if (!p.startsWith('/')) p = '/' + p; // D:/x -> /D:/x
  return 'file://' + encodeURI(p);
}

// Chromeのfile://ディレクトリ一覧ページ内の addRow(...) を解析する
function parseListing(html) {
  const rows = [];
  const re = /addRow\((.+?)\);<\/script>/g;
  let m;
  while ((m = re.exec(html))) {
    const toks = [...m[1].matchAll(/"((?:[^"\\]|\\.)*)"|(-?\d+)/g)].map((t) =>
      t[1] !== undefined
        ? t[1]
            .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
            .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
            .replace(/\\(.)/g, '$1')
        : Number(t[2])
    );
    // [name, urlName, isDir, size, sizeStr, mtimeSec, mtimeStr]
    if (toks.length < 3) continue;
    rows.push({
      name: toks[0],
      isDir: toks[2] === 1,
      size: toks[3],
      mtime: toks.find((v, i) => i >= 4 && typeof v === 'number'),
    });
  }
  return rows;
}

async function listDir(url) {
  const res = await fetch(url);
  // file:// の応答は成功時も status が 0 になるため ok では判定しない
  if (res.status !== 0 && !res.ok) throw new Error('HTTP ' + res.status);
  return parseListing(await res.text());
}

// ---- 除外指定 ----
// ・フォルダ名(dist-* など * 可)      → どの階層でも一致
// ・区切りを含む相対パス(src/test)     → アドオンのフォルダからの相対パスに一致
// ・ドライブから始まる絶対パス(D:\...) → そのフォルダに一致

const normalize = (p) => p.trim().replace(/^"|"$/g, '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

function buildExcluder(root, excludes = []) {
  const rules = excludes.map(normalize).filter(Boolean).map((p) => ({
    kind: /^[a-z]:/.test(p) ? 'abs' : p.includes('/') ? 'rel' : 'name',
    re: new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '$'),
  }));
  const base = normalize(root);
  return (name, rel) => {
    const target = { name: name.toLowerCase(), rel: rel.toLowerCase(), abs: `${base}/${rel.toLowerCase()}` };
    return rules.some((r) => r.re.test(target[r.kind]));
  };
}

async function scan(url, rel, out, isExcluded) {
  for (const r of await listDir(url)) {
    if (out.length >= MAX_ENTRIES) return;
    if (r.isDir) {
      const sub = rel ? `${rel}/${r.name}` : r.name;
      if (IGNORE_DIRS.has(r.name) || isExcluded(r.name, sub)) continue;
      await scan(url + encodeURIComponent(r.name) + '/', sub, out, isExcluded);
    } else {
      out.push([rel ? `${rel}/${r.name}` : r.name, `${r.size}|${r.mtime}`]);
    }
  }
}

async function fingerprint(path, excludes) {
  const out = [];
  try {
    await scan(toFileUrl(path), '', out, buildExcluder(path, excludes));
  } catch (e) {
    if (!/Failed to fetch/i.test(String(e && e.message))) throw e;
    throw new Error('フォルダを読めません(削除・移動されていないか、パスを確認してください)');
  }
  if (!out.length) throw new Error('ファイルが見つかりません(パスを確認してください)');
  out.sort((x, y) => (x[0] < y[0] ? -1 : 1));
  const hash = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(JSON.stringify(out)));
  return {
    fp: [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join(''),
    files: Object.fromEntries(out),
  };
}

// ---- リロード前の検査(manifest.json と、そこから参照されるファイル) ----

async function validate(path) {
  const root = toFileUrl(path);
  let manifest;
  try {
    const text = await (await fetch(root + 'manifest.json')).text();
    // Chromeはmanifest内のコメントを許容するので取り除いてから解析
    manifest = JSON.parse(
      text.replace(/^\uFEFF/, '').replace(/("(?:\\.|[^"\\])*")|\/\/.*|\/\*[\s\S]*?\*\//g, (_, str) => str || '')
    );
  } catch (e) {
    return [`manifest.json を読み込めません: ${e.message}`];
  }
  const refs = [
    manifest.background?.service_worker,
    ...(manifest.background?.scripts || []),
    manifest.action?.default_popup,
    manifest.options_page,
    manifest.options_ui?.page,
    ...(manifest.content_scripts || []).flatMap((c) => [...(c.js || []), ...(c.css || [])]),
  ].filter((f) => typeof f === 'string' && f && !f.includes('*'));
  const problems = [];
  for (const ref of new Set(refs)) {
    const file = ref.replace(/[?#].*$/, '').replace(/^\.?\//, '');
    try {
      await fetch(root + encodeURI(file));
    } catch {
      problems.push(`ファイルがありません: ${file}`);
    }
  }
  return problems;
}

// ---- unpacked拡張のパス自動検出 ----
// Chromeのプロファイル内 Preferences / Secure Preferences の extensions.settings[id].path を読む。
// 自分自身のIDが含まれるプロファイルを正しいものとして特定する。(Windows / Google Chrome想定)

async function readJson(url) {
  return (await fetch(url)).json();
}

async function findPrefFiles() {
  let users;
  try {
    users = await listDir('file:///C:/Users/');
  } catch (e) {
    throw new Error('C:\\Users を読めません(ファイルURLのアクセス許可を確認): ' + e.message);
  }
  if (!users.length) throw new Error('C:\\Users の一覧を解析できませんでした');
  const found = [];
  for (const u of users.filter((r) => r.isDir)) {
    const base = `file:///C:/Users/${encodeURIComponent(u.name)}/AppData/Local/Google/Chrome/User%20Data/`;
    let profiles;
    try { profiles = await listDir(base); } catch { continue; }
    for (const p of profiles.filter((r) => r.isDir && /^(Default|Profile \d+)$/.test(r.name))) {
      const dir = base + encodeURIComponent(p.name) + '/';
      const files = ['Secure Preferences', 'Preferences'].map((f) => dir + encodeURIComponent(f));
      let own = false;
      for (const f of files) {
        try {
          if ((await readJson(f)).extensions?.settings?.[chrome.runtime.id]) own = true;
        } catch { /* 無視 */ }
      }
      if (own) found.push(...files);
    }
  }
  if (!found.length) throw new Error('Chromeのプロファイル(Preferences)が見つかりませんでした');
  return found;
}

async function detectPath(id) {
  try {
    for (const f of await findPrefFiles()) {
      try {
        const p = (await readJson(f)).extensions?.settings?.[id]?.path;
        if (p && /^[A-Za-z]:[\\/]|^\//.test(p)) return { path: p, reason: '' };
      } catch { /* 次のファイルへ */ }
    }
    return { path: '', reason: 'このアドオンのパスが設定ファイルに見つかりません(unpackedではない可能性)' };
  } catch (e) {
    return { path: '', reason: String((e && e.message) || e) };
  }
}
