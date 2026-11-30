const test = require('node:test');
const assert = require('node:assert/strict');
const { parseUxLog } = require('../src/data-sources');

test('parses app port and remoting token from Ux log command line', () => {
  const line = '--product-install-mode=--app-port=52479 --remoting-auth-token=abcDEF123ghiJKL456mno --app-region=';
  assert.deepEqual(parseUxLog(line), { port: 52479, password: 'abcDEF123ghiJKL456mno', protocol: 'https', source: 'ux_log' });
});

test('uses the last occurrence when a log holds several launches', () => {
  const text = '--app-port=1111 --remoting-auth-token=old\n--app-port=2222 --remoting-auth-token=new';
  const parsed = parseUxLog(text);
  assert.equal(parsed.port, 2222);
  assert.equal(parsed.password, 'new');
});

test('returns null when the command line is absent', () => {
  assert.equal(parseUxLog('just some log noise'), null);
  assert.equal(parseUxLog('--app-port=2222'), null);
  assert.equal(parseUxLog(''), null);
});

test('国服日志没有 Command line arguments 标记时只认同时带 token 的 app-port 行', () => {
  const text = [
    '[0123] Cef CommandLine: --remote-debugging-port=9223 --app-port=1111',
    '--product-install-mode=--app-port=52480 --remoting-auth-token=abc --app-region='
  ].join('\n');
  assert.deepEqual(parseUxLog(text), { port: 52480, password: 'abc', protocol: 'https', source: 'ux_log' });
});

test('有标记时不看标记外的调试端口行', () => {
  const text = [
    'Cef CommandLine: --remote-debugging-port=9223 --app-port=1111 --remoting-auth-token=debug',
    'Command line arguments: --app-port=52481 --remoting-auth-token=real'
  ].join('\n');
  assert.deepEqual(parseUxLog(text), { port: 52481, password: 'real', protocol: 'https', source: 'ux_log' });
});
