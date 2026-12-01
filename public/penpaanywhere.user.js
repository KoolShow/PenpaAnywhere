// ==UserScript==
// @name         Open in PenpaAnywhere
// @name:zh-CN   在 PenpaAnywhere 中打开
// @name:ja      PenpaAnywhere で開く
// @namespace    https://koolshow.github.io/PenpaAnywhere/
// @version      1.0.1
// @description  Automatically open Penpa+, puzz.link, etc. in PenpaAnywhere on new tab
// @description:zh-CN 新标签页打开 Penpa+ 或 puzz.link 等谜题时自动跳转到 PenpaAnywhere
// @description:ja 新しいタブで Penpa+・puzz.link などを開いたときに自動で PenpaAnywhere を起動
// @author       KoolShow
// @icon         https://koolshow.github.io/PenpaAnywhere/favicon.svg
// @match        *://*/penpa-edit/*
// @match        *://puzz.link/p?*
// @match        *://pzprxs.vercel.app/p?*
// @match        *://pzv.jp/p.html?*
// @match        *://pzv.jp/p?*
// @grant        none
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';
  if (window.top !== window.self) return;

  const href = window.location.href;
  const isSupported =
    href.indexOf('/penpa-edit/') !== -1 ||
    /m=(?:edit|solve)/i.test(href) ||
    /\/puzz\.link\/p\?|pzprxs\.vercel\.app\/p\?|\/pzv\.jp\/p(\.html)?\?/i.test(href);
  if (!isSupported) return;

  const navEntry = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
  if (navEntry && (navEntry.type === 'reload' || navEntry.type === 'back_forward')) return;

  const SESSION_KEY = 'penpaanywhere_auto_opened';
  try {
    if (window.sessionStorage.getItem(SESSION_KEY)) return;
    window.sessionStorage.setItem(SESSION_KEY, '1');
  } catch {
    // Ignore storage access errors in restricted contexts
  }

  window.location.href = 'penpaanywhere://open?url=' + encodeURIComponent(href);
})();
