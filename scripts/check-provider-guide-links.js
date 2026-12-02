#!/usr/bin/env node
// Check the provider guide urls: one line per url, results JSON to argv[2] if given.
'use strict';

const fs = require('fs');
const path = require('path');

const guidesPath = path.join(__dirname, '..', 'templates', 'provider-guides.json');
const guides = JSON.parse(fs.readFileSync(guidesPath, 'utf8'));
const timeoutMs = 20000;
const userAgent = 'Mozilla/5.0 (link check)';

async function checkUrl(id, url) {
  const result = { id, url, status: null, location: null, ok: false, note: null };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { 'User-Agent': userAgent }
    });
    result.status = res.status;
    if (res.status >= 300 && res.status < 400) {
      result.location = res.headers.get('location');
      result.ok = true;
      result.note = 'redirect';
    } else if (res.status >= 200 && res.status < 300) {
      result.ok = true;
      result.note = 'ok';
    } else if (res.status === 401 || res.status === 403) {
      result.ok = true;
      result.note = 'login wall';
    } else {
      result.note = 'unexpected status';
    }
  } catch (err) {
    result.note = `error: ${err.message}`;
  } finally {
    clearTimeout(timer);
  }
  return result;
}

(async () => {
  const results = [];
  for (const provider of guides.providers) {
    const r = await checkUrl(provider.id, provider.url);
    results.push(r);
    console.log(`${provider.id}\t${provider.url}\tstatus=${r.status === null ? 'n/a' : r.status}\t${r.location ? `location=${r.location}\t` : ''}${r.ok ? 'ok' : `FAIL (${r.note})`}`);
  }
  const allOk = results.every((r) => r.ok);
  if (process.argv[2]) {
    fs.writeFileSync(process.argv[2], JSON.stringify(results, null, 2) + '\n');
  }
  process.exitCode = allOk ? 0 : 1;
})().catch((err) => {
  console.error(`fatal: ${err.message}`);
  process.exitCode = 1;
});
