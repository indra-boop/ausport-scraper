'use strict';
// Test-only preload for test-main-guards.js: serves day pages from local files,
// simulates timeouts, records dashboard POSTs instead of hitting the network,
// fixes the clock and skips retry back-off sleeps. Nothing leaves the machine.
const fs = require('node:fs');
const path = require('node:path');
const axios = require(require.resolve('axios', { paths: [path.join(__dirname, '..')] }));

const pages = JSON.parse(process.env.E2E_PAGE_MAP || '{}');
const failures = JSON.parse(process.env.E2E_FAIL_MAP || '{}');
if (process.env.E2E_FAKE_NOW) {
  const fixed = Date.parse(process.env.E2E_FAKE_NOW);
  Date.now = () => fixed;
}
const realSetTimeout = global.setTimeout;
global.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms > 50 ? 0 : ms, ...args);

axios.get = async (url) => {
  const key = String(url).replace(/\/+$/, '').split('/').pop();
  const failure = Array.isArray(failures[key]) ? failures[key].shift() : failures[key];
  if (failure === 500) {
    throw Object.assign(new Error('Internal Server Error'), { response: { status: 500 } });
  }
  if (failure === 'timeout') {
    throw Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' });
  }
  const mapped = pages[key];
  const file = Array.isArray(mapped) ? (mapped.length > 1 ? mapped.shift() : mapped[0]) : mapped;
  if (!file) throw new Error(`E2E: no page mapped for ${key}`);
  return { status: 200, data: fs.readFileSync(file, 'utf8'), headers: {} };
};
axios.post = async (url, body) => {
  fs.appendFileSync(process.env.E2E_POST_LOG, JSON.stringify({ url, body }) + '\n');
  return { status: 200, data: { ok: true } };
};
