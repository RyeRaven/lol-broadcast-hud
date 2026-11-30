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
  return spawn(process.execPath, args, {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      RB_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'khada-routes-')),
      RB_OCR_SUPERVISE: '0'
    }, env),
    stdio: ['ignore', 'pipe', 'pipe']
  });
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

function request(port, method, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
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
  } finally {
    await stopRun(child);
  }
});
