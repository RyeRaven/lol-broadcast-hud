const test = require('node:test');
const assert = require('node:assert/strict');
const { formatDiagnostics, formatTrace } = require('../src/diagnostics');
const { notFoundPage } = require('../src/pages/not-found');

test('诊断报告包含端口、发现过程、卡点和提示，且不泄露密码', () => {
  const text = formatDiagnostics({
    generatedAt: '2026-01-01T00:00:00.000Z',
    appVersion: '0.2.5',
    port: 3210,
    platform: 'win32',
    osType: 'Windows_NT',
    osRelease: '10.0.19045',
    arch: 'x64',
    nodeVersion: 'v22.0.0',
    lcu: { connected: false, discovery: 'lockfile', port: 54321, lastError: 'HTTP 404', stage: '进程命令行' },
    probe: { ok: false, reason: 'HTTP 404', hint: '端口有响应但不是 League 客户端 API' },
    trace: [
      { step: '启动参数', status: 'miss', detail: '未提供 RIOT_CLIENT_COMMAND_LINE' },
      { step: 'Ux 日志', status: 'hit', detail: '端口 54321' }
    ],
    obs: { connected: true, url: 'ws://127.0.0.1:4455' },
    state: { mode: 'live', phase: 'draft', players: 10, gameTime: 0 },
    env: { RIOT_LCU_PORT: '', RIOT_REMOTING_AUTH_TOKEN: '', RIOT_LOCKFILE: '', RB_DATA_DIR: 'C:/data' },
    processes: 'LeagueClient.exe 1234 C:/x/LeagueClient.exe'
  });
  assert.match(text, /应用版本：0\.2\.5/);
  assert.match(text, /http:\/\/127\.0\.0\.1:3210/);
  assert.match(text, /卡在：进程命令行/);
  assert.match(text, /\[未命中\] 启动参数/);
  assert.match(text, /\[命中\] Ux 日志/);
  assert.match(text, /端口有响应但不是 League 客户端 API/);
  assert.match(text, /LeagueClient\.exe 1234/);
  assert.doesNotMatch(text, /password|remoting-auth-token=/i);
});

test('formatTrace 对空发现过程给出明确说明', () => {
  assert.deepEqual(formatTrace([]), ['  （本次运行尚未执行连接发现）']);
});

test('404 页面显示当前端口和可用页面完整地址', () => {
  const html = notFoundPage(3210, '/overlay/nope');
  assert.match(html, /404/);
  assert.match(html, /http:\/\/127\.0\.0\.1:3210/);
  assert.match(html, /\/overlay\/nope/);
  assert.match(html, /\/overlay\/bp/);
  assert.match(html, /\/broadcast\/stage/);
});
