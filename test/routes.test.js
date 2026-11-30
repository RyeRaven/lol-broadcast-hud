const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');

function allocatePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function spawnNode(args, env) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khada-routes-'));
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      RB_DATA_DIR: dataDir,
      RB_OCR_SUPERVISE: '0'
    }, env),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.rbDataDir = dataDir;
  return child;
}

function waitForOutput(child, needle, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => { cleanup(); reject(new Error('timeout waiting for ' + needle + '; output=' + buffer)); }, timeoutMs);
    function cleanup() { clearTimeout(timer); child.stdout.off('data', onData); child.stderr.off('data', onData); child.off('exit', onExit); }
    function onData(chunk) { buffer += chunk.toString(); if (buffer.includes(needle)) { cleanup(); resolve(buffer); } }
    function onExit(code) { cleanup(); reject(new Error('server exited code ' + code + ' output=' + buffer)); }
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', onExit);
  });
}

function stopRun(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    child.on('exit', () => resolve());
    child.kill();
    setTimeout(resolve, 3000).unref();
  });
}

function request(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {};
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('友好 404、旧路径跳转、favicon 与诊断下载', async () => {
  const port = await allocatePort();
  const child = spawnNode(['src/main.js'], {
    PORT: String(port),
    LIVE_CLIENT_URL: 'http://127.0.0.1:9',
    RIOT_LCU_PORT: '9',
    RIOT_REMOTING_AUTH_TOKEN: '',
    RIOT_CLIENT_COMMAND_LINE: '',
    RIOT_LOCKFILE: ''
  });
  try {
    await waitForOutput(child, 'Khada Jhin running at');

    const page404 = await request(port, 'GET', '/definitely-not-a-page');
    assert.equal(page404.status, 404);
    assert.match(String(page404.headers['content-type']), /text\/html/);
    assert.match(page404.body, /404/);
    assert.ok(page404.body.includes('http://127.0.0.1:' + port));
    assert.match(page404.body, /\/overlay\/bp/);

    const api404 = await request(port, 'GET', '/api/definitely-not-an-endpoint');
    assert.equal(api404.status, 404);
    assert.match(String(api404.headers['content-type']), /application\/json/);
    assert.equal(JSON.parse(api404.body).error, 'not_found');

    const legacy = await request(port, 'GET', '/overlay/hud');
    assert.equal(legacy.status, 302);
    assert.equal(legacy.headers.location, '/overlay/hud-broadcast');

    const favicon = await request(port, 'GET', '/favicon.ico');
    assert.equal(favicon.status, 204);

    const diagnostics = await request(port, 'GET', '/api/diagnostics');
    assert.equal(diagnostics.status, 200);
    assert.match(String(diagnostics.headers['content-type']), /text\/plain/);
    assert.match(String(diagnostics.headers['content-disposition']), /attachment/);
    assert.match(diagnostics.body, /Khada Jhin 诊断报告/);
    assert.match(diagnostics.body, /应用版本：/);

    const initialLcu = await request(port, 'GET', '/api/lcu-config');
    assert.equal(initialLcu.status, 200);
    const initialConfig = JSON.parse(initialLcu.body);
    assert.equal(initialConfig.mode, 'auto');
    assert.equal(initialConfig.hasToken, false);
    assert.equal(Object.prototype.hasOwnProperty.call(initialConfig, 'token'), false);

    const manual = await request(port, 'POST', '/api/lcu-config', { mode: 'manual', port: 54321, token: 'manual-secret' });
    assert.equal(manual.status, 200);
    const manualConfig = JSON.parse(manual.body);
    assert.equal(manualConfig.ok, true);
    assert.equal(manualConfig.lcu.mode, 'manual');
    assert.equal(manualConfig.lcu.port, 54321);
    assert.equal(manualConfig.lcu.hasToken, true);
    assert.equal(Object.prototype.hasOwnProperty.call(manualConfig.lcu, 'token'), false);

    const stateAfterManual = await request(port, 'GET', '/api/state');
    assert.equal(stateAfterManual.status, 200);
    assert.equal(stateAfterManual.body.includes('manual-secret'), false);

    const savedConfig = JSON.parse(fs.readFileSync(path.join(child.rbDataDir, 'data', 'config.json'), 'utf8'));
    assert.equal(savedConfig.lcu.mode, 'manual');
    assert.equal(savedConfig.lcu.port, 54321);
    assert.equal(JSON.stringify(savedConfig).includes('manual-secret'), false);

    const manualDiagnostics = await request(port, 'GET', '/api/diagnostics');
    assert.equal(manualDiagnostics.status, 200);
    assert.match(manualDiagnostics.body, /连接模式：手动/);
    assert.match(manualDiagnostics.body, /手动 token：已设置（不输出）/);
    assert.equal(manualDiagnostics.body.includes('manual-secret'), false);

    const rawLine = await request(port, 'POST', '/api/lcu-config', { mode: 'manual', raw: 'LeagueClient:999:54321:raw-secret:https' });
    assert.equal(rawLine.status, 200);
    const rawConfig = JSON.parse(rawLine.body);
    assert.equal(rawConfig.ok, true);
    assert.equal(rawConfig.lcu.mode, 'manual');
    assert.equal(rawConfig.lcu.port, 54321);
    assert.equal(rawConfig.lcu.hasToken, true);
    assert.equal(Object.prototype.hasOwnProperty.call(rawConfig.lcu, 'token'), false);
    assert.equal((await request(port, 'GET', '/api/state')).body.includes('raw-secret'), false);
    assert.equal(fs.readFileSync(path.join(child.rbDataDir, 'data', 'config.json'), 'utf8').includes('raw-secret'), false);

    const rawArgs = await request(port, 'POST', '/api/lcu-config', { mode: 'manual', raw: '--app-port=54323 --remoting-auth-token=raw-args-secret' });
    assert.equal(rawArgs.status, 200);
    assert.equal(JSON.parse(rawArgs.body).lcu.port, 54323);

    const rawBad = await request(port, 'POST', '/api/lcu-config', { mode: 'manual', raw: 'not a lockfile line' });
    assert.equal(rawBad.status, 400);
    assert.equal(JSON.parse(rawBad.body).error, 'unrecognized_input');

    const invalidManual = await request(port, 'POST', '/api/lcu-config', { mode: 'manual' });
    assert.equal(invalidManual.status, 400);
    assert.equal(JSON.parse(invalidManual.body).error, 'manual_requires_lockfile_or_port');

    const missingToken = await request(port, 'POST', '/api/lcu-config', { mode: 'manual', port: 54322 });
    assert.equal(missingToken.status, 400);
    assert.equal(JSON.parse(missingToken.body).error, 'manual_token_required');

    const auto = await request(port, 'POST', '/api/lcu-config', { mode: 'auto' });
    assert.equal(auto.status, 200);
    const autoConfig = JSON.parse(auto.body);
    assert.equal(autoConfig.lcu.mode, 'auto');
    assert.equal(autoConfig.lcu.hasToken, false);
  } finally {
    await stopRun(child);
  }
});
