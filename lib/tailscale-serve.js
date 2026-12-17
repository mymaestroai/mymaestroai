'use strict';
// Reading what `tailscale serve status` / `tailscale funnel status` print (shared by lib/security-check.js and lib/share-address.js). Pure.

/** Output of `tailscale serve status` / `tailscale funnel status` -> [{ url, funnel, target: { raw, port } }] */
function parseTailscaleServe(text) {
  const serves = [];
  let cur = null;
  for (const line of String(text || '').split('\n')) {
    const head = line.match(/^(https?:\/\/\S+)\s+\((tailnet only|Funnel on)\)/i);
    if (head) { cur = { url: head[1], funnel: /funnel on/i.test(head[2]), target: null }; serves.push(cur); continue; }
    const tgt = line.match(/^\s*\|--\s+\S+\s+proxy\s+(\S+)/);
    if (tgt && cur && !cur.target) { const pm = tgt[1].match(/:(\d+)(\/|$)/); cur.target = { raw: tgt[1], port: pm ? parseInt(pm[1], 10) : null }; }
  }
  return serves;
}

module.exports = { parseTailscaleServe };
