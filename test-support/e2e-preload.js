'use strict';
// Test-only preload for test-main-guards.js: serves day pages from local files
// and records dashboard POSTs instead of hitting the network. Fixes the clock.
const fs = require('node:fs');
const axios = require(require.resolve('axios', { paths: [require('node:path').join(__dirname, '..')] }));

const pages = JSON.parse(process.env.E2E_PAGE_MAP || '{}');
if (process.env.E2E_FAKE_NOW) {
  const fixed = Date.parse(process.env.E2E_FAKE_NOW);
  Date.now = () => fixed;
}
axios.get = async (url) => {
  const key = String(url).replace(/\/+$/, '').split('/').pop();
  if (!pages[key]) throw new Error(`E2E: no page mapped for ${key}`);
  return { status: 200, data: fs.readFileSync(pages[key], 'utf8'), headers: {} };
};
axios.post = async (url, body) => {
  fs.appendFileSync(process.env.E2E_POST_LOG, JSON.stringify({ url, body }) + '\n');
  return { status: 200, data: { ok: true } };
};
