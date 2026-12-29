'use strict';
// App rooms: the setup check "docker" (does Docker answer for the account the hub runs as). Everything else is in server.js.
const { execFile } = require('node:child_process');

const NO_DOCKER = 'Docker did not answer. Install Docker and start it, make sure the account your Maestro runs under may use it, then check again.';
const docker = (args, timeout) => new Promise((resolve) => execFile('docker', args, { timeout, encoding: 'utf8', maxBuffer: 1 << 20 }, (err, stdout) => resolve({ err, stdout: String(stdout || '') })));

module.exports = {
  checks: {
    async docker(ctx) {
      const platform = (ctx && ctx.platform) || process.platform;
      if (platform !== 'linux' && platform !== 'darwin') return { ok: false, summary: 'App rooms runs on Linux and Mac.' };
      const r = await docker(['version', '--format', '{{.Server.Version}}'], 15000);
      if (r.err || !r.stdout.trim()) return { ok: false, summary: NO_DOCKER };
      return { ok: true, summary: `Docker answers (version ${r.stdout.trim().slice(0, 20)}).` };
    },
  },
};
