const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');
const http = require('http');
const { requestJson, readRiotLockfile, manualLcuConnection, parseManualLcuInput, dataDragonUrl, liveClientBase } = require('../src/data-sources');
test('reads Riot lockfile', () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-')); const f = path.join(d, 'lockfile'); fs.writeFileSync(f, 'LeagueClient:1234:54321:secret:https'); assert.deepEqual(readRiotLockfile(f), { process: 'LeagueClient', pid: 1234, port: 54321, password: 'secret', protocol: 'https' }); });
test('manual LCU 优先读 lockfile 路径', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-'));
  const f = path.join(d, 'lockfile');
  fs.writeFileSync(f, 'LeagueClient:1234:54321:secret:https');
  const result = manualLcuConnection({ mode: 'manual', lockfilePath: f });
  assert.equal(result.reason, null);
  assert.equal(result.connection.source, 'manual_lockfile');
  assert.equal(result.connection.port, 54321);
  assert.equal(result.connection.password, 'secret');
});
test('manual LCU 支持端口 + token，lockfile 失效时回退端口方式', () => {
  assert.deepEqual(manualLcuConnection({ mode: 'manual', port: '54321', token: 'tok' }).connection, { port: 54321, password: 'tok', protocol: 'https', source: 'manual' });
  const fallback = manualLcuConnection({ mode: 'manual', lockfilePath: path.join(os.tmpdir(), 'missing-lockfile'), port: 54322, token: 'tok2' });
  assert.equal(fallback.reason, null);
  assert.equal(fallback.connection.source, 'manual');
  assert.equal(fallback.connection.port, 54322);
});
test('parseManualLcuInput 解析 lockfile 整行与启动参数', () => {
  assert.deepEqual(parseManualLcuInput('LeagueClient:1234:54321:secret:https'), { port: 54321, token: 'secret', lockfilePath: '' });
  assert.deepEqual(parseManualLcuInput('--app-port=54321 --remoting-auth-token=tok --other=x'), { port: 54321, token: 'tok', lockfilePath: '' });
  assert.deepEqual(parseManualLcuInput('LeagueClient.exe --app-port=54322 --remoting-auth-token=tok2'), { port: 54322, token: 'tok2', lockfilePath: '' });
});
test('parseManualLcuInput 接受 lockfile 路径与客户端目录', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-'));
  const f = path.join(d, 'lockfile');
  fs.writeFileSync(f, 'LeagueClient:1234:54321:secret:https');
  assert.deepEqual(parseManualLcuInput(f), { port: null, token: '', lockfilePath: f });
  assert.deepEqual(parseManualLcuInput(d), { port: null, token: '', lockfilePath: f });
});
test('parseManualLcuInput 空输入与乱码给出原因', () => {
  assert.deepEqual(parseManualLcuInput(''), { error: 'empty_input' });
  assert.deepEqual(parseManualLcuInput('hello world'), { error: 'unrecognized_input' });
  assert.deepEqual(parseManualLcuInput('https://127.0.0.1:54321'), { error: 'unrecognized_input' });
});
test('manual LCU 缺配置时给出明确原因', () => {
  assert.deepEqual(manualLcuConnection({ mode: 'auto' }), { connection: null, reason: 'not_manual' });
  assert.equal(manualLcuConnection({ mode: 'manual' }).reason, 'manual_config_missing');
  assert.equal(manualLcuConnection({ mode: 'manual', port: 54321 }).reason, 'manual_token_missing');
  assert.equal(manualLcuConnection({ mode: 'manual', lockfilePath: path.join(os.tmpdir(), 'definitely-missing-lockfile') }).reason, 'manual_lockfile_unreadable');
});
test('builds Data Dragon URL', () => assert.equal(dataDragonUrl('15.21.1', 'champion', 'Ahri'), 'https://ddragon.leagueoflegends.com/cdn/15.21.1/img/champion/Ahri.png'));
test('normalizes Live Client URL from full URL, host:port and numeric port', () => {
  assert.equal(liveClientBase('http://127.0.0.1:2999'), 'http://127.0.0.1:2999');
  assert.equal(liveClientBase({ url: 'https://127.0.0.1:4123/liveclientdata' }), 'https://127.0.0.1:4123');
  assert.equal(liveClientBase({ host: '127.0.0.1', port: 3800 }), 'https://127.0.0.1:3800');
  assert.equal(liveClientBase('3801'), 'https://127.0.0.1:3801');
  assert.equal(liveClientBase('localhost:3802'), 'https://localhost:3802');
  assert.equal(liveClientBase(''), 'https://127.0.0.1:2999');
});

test('requestJson 在响应超过 maxResponseBytes 时立即中断并报错', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"data":"');
    res.write('x'.repeat(4096));
    res.end('"}');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  try {
    await assert.rejects(
      requestJson('http://127.0.0.1:' + port + '/big', { maxResponseBytes: 1024 }),
      error => error && error.code === 'response_too_large' && error.maxResponseBytes === 1024
    );
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

const { parseRiotClientArgs, connectionFromEnv } = require("../src/data-sources");
test("parses startup args", () => assert.deepEqual(parseRiotClientArgs("LeagueClient.exe --app-port=12345 --remoting-auth-token=abcXYZ"), { port: 12345, password: "abcXYZ", protocol: "https", source: "startup_args" }));
test("reads env connection", () => assert.deepEqual(connectionFromEnv({ RIOT_LCU_PORT: "23456", RIOT_REMOTING_AUTH_TOKEN: "token" }), { port: 23456, password: "token", protocol: "https", source: "environment" }));
test("startup args 不把 --riotclient-app-port 当成游戏端口", () => {
  assert.equal(parseRiotClientArgs("RiotClientServices.exe --riotclient-app-port=5555 --remoting-auth-token=t"), null);
  assert.deepEqual(
    parseRiotClientArgs("LeagueClient.exe --riotclient-app-port=5555 --app-port=6666 --remoting-auth-token=zzz"),
    { port: 6666, password: "zzz", protocol: "https", source: "startup_args" }
  );
});
