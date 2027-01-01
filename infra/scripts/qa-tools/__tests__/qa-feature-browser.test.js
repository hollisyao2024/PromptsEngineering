'use strict';

// Explicit real-browser contract. It runs only local HTML, uses a disposable
// profile and never talks to an account, checkout service or payment provider.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');
const { shop } = require('./qa-feature.helpers');

function browser() {
  const local = process.env.LOCALAPPDATA;
  const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']].filter(Boolean);
  const candidates = [process.env.XIRANG_TEST_BROWSER];
  for (const root of roots) candidates.push(path.join(root, 'Google/Chrome/Application/chrome.exe'),
    path.join(root, 'Microsoft/Edge/Application/msedge.exe'));
  if (local) {
    const cache = path.join(local, 'ms-playwright');
    if (fs.existsSync(cache)) {
      for (const version of fs.readdirSync(cache).filter(x => /^chromium_headless_shell-\d+$/.test(x)).sort().reverse()) {
        candidates.push(path.join(cache, version, 'chrome-headless-shell-win64/chrome-headless-shell.exe'));
      }
    }
  }
  candidates.push('/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  return candidates.find(x => x && path.isAbsolute(x) && fs.existsSync(x) && fs.statSync(x).isFile());
}

// This fixture's UI handler and external assertions deliberately share no
// expected value. Inject drift and a product regression before the good build.
function documentFor(mode) {
  const button = mode === 'drift' ? 'moved' : 'checkout';
  const page = mode === 'broken' ? '购物车' : '进入支付页';
  return '<!doctype html><meta charset="utf-8"><body><span id="items">1</span>' +
    '<button id="' + button + '">结算</button><main id="screen">购物车</main>' +
    '<script>document.querySelector("button").onclick = function(){document.querySelector("main").textContent="' + page + '"};' +
    'const p=new URLSearchParams(location.hash.slice(1));const target=document.querySelector(p.get("entry"));' +
    'if(target && document.querySelector("#items").textContent==="1"){target.click();' +
    'document.body.dataset.found="yes";document.body.dataset.result=document.querySelector(p.get("readback")).textContent}' +
    'else{document.body.dataset.found="no"}</script></body>';
}

test('X06 AC1.5: isolated Chromium clicks the mapped control, reads the actual DOM and removes its profile', async t => {
  const { findFeatures } = require('../qa-feature-map');
  const { runFeature } = require('../qa-feature-driver');
  const executable = browser();
  assert.ok(executable, 'DRIVER_MISSING: set XIRANG_TEST_BROWSER to an installed Chromium executable');
  const s = shop(t);
  const f = findFeatures(s.projectRoot, '前往收银台').matches[0];
  const parent = fs.realpathSync(s.root);
  for (const [mode, verdict] of [['drift', 'ENTRY_DRIFT'], ['broken', 'PRODUCT_FAILURE'], ['fixed', 'VERIFIED']]) {
    const work = fs.mkdtempSync(path.join(parent, 'browser-'));
    const driver = {
      prepare() {
        const file = path.join(work, 'index.html');
        fs.writeFileSync(file, documentFor(mode));
        const url = pathToFileURL(file);
        url.hash = new URLSearchParams({ entry: f.entry, readback: f.readback }).toString();
        return { url };
      },
      operate({ url }) {
        const run = spawnSync(executable, ['--headless', '--disable-gpu', '--disable-extensions', '--no-first-run',
          '--disable-background-networking', '--no-default-browser-check', '--disable-sync',
          '--user-data-dir=' + path.join(work, 'profile'), '--dump-dom', url.href],
        { cwd: work, encoding: 'utf8', windowsHide: true, timeout: 30000 });
        if (run.status !== 0 || !/data-found="(yes|no)"/.test(run.stdout)) {
          t.diagnostic('Chromium result ' + (run.error?.code || run.status) + ', DOM bytes ' + (run.stdout || '').length);
          throw Error('DOM unavailable');
        }
        return { found: run.stdout.includes('data-found="yes"'), value: /data-result="([^"]+)"/.exec(run.stdout)?.[1] };
      },
      cleanup() {
        const target = fs.realpathSync(work);
        if (target !== work || path.dirname(target) !== parent || !path.basename(target).startsWith('browser-')) return false;
        fs.rmSync(target, { recursive: true, maxRetries: 5, retryDelay: 200 });
        return !fs.existsSync(target);
      },
    };
    const out = await runFeature(f, new Map([[f.driver, driver]]));
    t.diagnostic(path.basename(executable) + ' ' + mode + ' ' + out.verdict);
    assert.equal(out.verdict, verdict);
    assert.equal(fs.existsSync(work), false);
  }
});
