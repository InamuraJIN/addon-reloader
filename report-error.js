// 開発中のアドオンに組み込むと、実行時エラーが Addon Reloader から通知されます。
// service worker: 先頭で importScripts('report-error.js') (moduleなら import './report-error.js')
// popup などのHTML: 他のscriptより前に <script src="report-error.js"></script>
(() => {
  const RELOADER_ID = '__RELOADER_ID__';
  if (globalThis.__addonReloaderHooked) return;
  globalThis.__addonReloaderHooked = true;

  const own = chrome.runtime.getURL('');
  const inContent = typeof location !== 'undefined' && location.protocol !== 'chrome-extension:';
  const report = (message) => {
    try {
      chrome.runtime.sendMessage(
        RELOADER_ID,
        { type: 'addon-error', message: String(message).slice(0, 500) },
        () => void chrome.runtime.lastError
      );
    } catch { /* 通知の失敗は無視 */ }
  };

  // chrome.* のイベントリスナー内の例外は Chrome が内部で捕まえ、error イベントに届かないので包んで拾う
  const wrappers = new WeakMap();
  const wrap = (fn) => {
    if (typeof fn !== 'function') return fn;
    if (!wrappers.has(fn)) {
      wrappers.set(fn, function (...args) {
        try {
          return fn.apply(this, args);
        } catch (e) {
          const at = String(e?.stack || '').split('\n')[1]?.split(own)[1]?.replace(/\)$/, '');
          report((e?.message || String(e)) + (at ? ` (${at})` : ''));
          throw e; // Chromeのエラー画面にもそのまま残す
        }
      });
    }
    return wrappers.get(fn);
  };
  const hook = (event) => {
    const { addListener, removeListener, hasListener } = event;
    event.addListener = (fn, ...rest) => addListener.call(event, wrap(fn), ...rest);
    event.removeListener = (fn) => removeListener.call(event, wrappers.get(fn) || fn);
    event.hasListener = (fn) => hasListener.call(event, wrappers.get(fn) || fn);
  };
  // chrome.runtime.onMessage や chrome.storage.local.onChanged のような全イベントを順に包む
  const walk = (api, depth) => {
    for (const key in api) {
      try {
        const value = api[key];
        if (!value || typeof value !== 'object') continue;
        if (typeof value.addListener === 'function') hook(value);
        else if (depth > 0) walk(value, depth - 1);
      } catch { /* 使えないAPIは飛ばす */ }
    }
  };
  walk(chrome, 2);

  addEventListener('error', (e) => {
    if (inContent && !e.filename?.startsWith(own)) return; // ページ側のエラーは除く
    report(`${e.message} (${(e.filename || '').replace(own, '')}:${e.lineno})`);
  });
  addEventListener('unhandledrejection', (e) => {
    if (inContent && !String(e.reason?.stack || '').includes(own)) return;
    report('Unhandled: ' + (e.reason?.message || e.reason));
  });
  if (!inContent) {
    const original = console.error.bind(console);
    console.error = (...args) => {
      original(...args);
      report(args.map((a) => a?.message || String(a)).join(' '));
    };
  }
})();
