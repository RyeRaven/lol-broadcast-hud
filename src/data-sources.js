const https = require('https');
const fs = require('fs');
const { execFile } = require('child_process');
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
function requestJson(url, options = {}) {
  return new Promise((resolve, reject) => {
    const transport = url.startsWith('http://') ? require('http') : https;
    const headers = { ...(options.headers || {}) };
    const maxResponseBytes = Number(options.maxResponseBytes) > 0 ? Number(options.maxResponseBytes) : DEFAULT_MAX_RESPONSE_BYTES;
    let payload = null;
    if (options.body !== undefined && options.body !== null) {
      payload = Buffer.from(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const req = transport.request(url, { method: options.method || 'GET', rejectUnauthorized: false, timeout: options.timeout || 1200, headers }, res => {
      let body = '';
      let responseSize = 0;
      res.on('data', chunk => {
        if (settled) return;
        responseSize += Buffer.byteLength(chunk);
        if (responseSize > maxResponseBytes) {
          // 超限立即断开连接，避免把异常大的响应堆积在内存里。
          finish(reject, Object.assign(new Error('Response too large'), { code: 'response_too_large', maxResponseBytes }));
          res.destroy();
          return;
        }
        body += chunk;
      });
      res.on('error', error => finish(reject, error));
      res.on('end', () => {
        if (settled) return;
        if (res.statusCode < 200 || res.statusCode >= 300) return finish(reject, new Error(`HTTP ${res.statusCode}`));
        if (!body.trim()) return finish(resolve, null);
        try { finish(resolve, JSON.parse(body)); } catch { finish(reject, new Error('Invalid JSON')); }
      });
    });
    req.on('error', error => finish(reject, error));
    req.on('timeout', () => req.destroy(new Error('Request timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}
function readRiotLockfile(file) { if (!fs.existsSync(file)) return null; const p = fs.readFileSync(file, 'utf8').trim().split(':'); if (p.length < 5) return null; return { process: p[0], pid: Number(p[1]), port: Number(p[2]), password: p[3], protocol: p[4] }; }
// 手动连接：优先 lockfile（客户端重启后仍能读到新端口/token），其次端口 + remoting-auth-token。
// 返回 {connection, reason}；connection 为 null 时 reason 用于控台提示和诊断报告，绝不包含 token。
function manualLcuConnection(config) {
  const source = config && typeof config === 'object' ? config : {};
  if (source.mode !== 'manual') return { connection: null, reason: 'not_manual' };
  const lockfilePath = String(source.lockfilePath == null ? '' : source.lockfilePath).trim();
  let lockError = null;
  if (lockfilePath) {
    try {
      const lock = readRiotLockfile(lockfilePath);
      if (lock && Number(lock.port) > 0) return { connection: { ...lock, source: 'manual_lockfile' }, reason: null };
      lockError = 'manual_lockfile_unreadable';
    } catch {
      lockError = 'manual_lockfile_unreadable';
    }
  }
  const port = Number(source.port);
  const token = String(source.token == null ? '' : source.token).trim();
  if (Number.isInteger(port) && port > 0 && port < 65536 && token) {
    return { connection: { port, password: token, protocol: 'https', source: 'manual' }, reason: null };
  }
  if (lockError) return { connection: null, reason: lockError };
  if (Number.isInteger(port) && port > 0 && port < 65536) return { connection: null, reason: 'manual_token_missing' };
  return { connection: null, reason: 'manual_config_missing' };
}
// 解析用户粘贴的一行：lockfile 内容、启动参数，或 lockfile 路径/客户端目录。
// 只返回端口和 token；token 是否落盘由调用方决定（当前策略：永不写配置文件）。
function parseManualLcuInput(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return { error: 'empty_input' };
  const args = parseRiotClientArgs(text);
  if (args) return { port: args.port, token: args.password, lockfilePath: '' };
  const parts = text.split(':');
  if (parts.length >= 5) {
    const port = Number(parts[2]);
    const token = parts.slice(3, -1).join(':').trim();
    if (Number.isInteger(port) && port > 0 && port < 65536 && token) return { port, token, lockfilePath: '' };
  }
  try {
    if (fs.existsSync(text)) {
      const stat = fs.statSync(text);
      if (stat.isFile()) return { port: null, token: '', lockfilePath: text };
      if (stat.isDirectory()) {
        const candidate = require('path').join(text, 'lockfile');
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return { port: null, token: '', lockfilePath: candidate };
      }
    }
  } catch {}
  return { error: 'unrecognized_input' };
}
async function probeLcu(file) { const lock = readRiotLockfile(file); if (!lock) return { ok: false, source: 'lcu', reason: 'lockfile_not_found' }; try { const auth = Buffer.from(`riot:${lock.password}`).toString('base64'); const phase = await requestJson(`https://127.0.0.1:${lock.port}/lol-gameflow/v1/gameflow-phase`, { headers: { Authorization: `Basic ${auth}` } }); return { ok: true, source: 'lcu', phase, port: lock.port }; } catch (e) { return { ok: false, source: 'lcu', reason: e.message, port: lock.port }; } }
function liveClientBase(input = process.env.LIVE_CLIENT_URL || 'https://127.0.0.1:2999') {
  if (input && typeof input === 'object') {
    if (input.url) return liveClientBase(input.url);
    if (input.port) return 'https://' + (input.host || '127.0.0.1') + ':' + Number(input.port);
  }
  const text = String(input == null ? '' : input).trim();
  if (!text) return 'https://127.0.0.1:2999';
  if (/^https?:\/\//i.test(text)) { try { const u = new URL(text); return u.protocol + '//' + u.host; } catch { return 'https://127.0.0.1:2999'; } }
  if (/^\d+$/.test(text)) return 'https://127.0.0.1:' + text;
  return 'https://' + text.replace(/^\/+/, '');
}
async function probeLiveClient(target = process.env.LIVE_CLIENT_URL || 'https://127.0.0.1:2999') {
  const base = liveClientBase(target);
  let port = 2999;
  try { const parsed = new URL(base); port = Number(parsed.port) || (parsed.protocol === 'http:' ? 80 : 443); } catch {}
  try { return { ok: true, source: 'live_client', data: await requestJson(base + '/liveclientdata/allgamedata', { maxResponseBytes: MAX_RESPONSE_BYTES }) }; } catch (e) { return { ok: false, source: 'live_client', reason: e.message, port, url: base }; }
}
function dataDragonUrl(v, k, id) { const b = `https://ddragon.leagueoflegends.com/cdn/${v}`; if (k === 'champion') return `${b}/img/champion/${id}.png`; if (k === 'item') return `${b}/img/item/${id}.png`; if (k === 'summoner') return `${b}/img/spell/${id}.png`; throw new Error('Unsupported Data Dragon kind'); }
function ensureCacheDir(dir) { fs.mkdirSync(dir, { recursive: true }); return dir; }
module.exports = { requestJson, readRiotLockfile, probeLcu, probeLiveClient, liveClientBase, dataDragonUrl, ensureCacheDir, DEFAULT_MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES };

// 国服客户端优先使用启动参数：--app-port 与 --remoting-auth-token。

function parseRiotClientArgs(commandLine) {
  const text = String(commandLine || "");
  const portMatch = text.match(/--app-port[=\s]+(\d+)/i);
  const tokenMatch = text.match(/--remoting-auth-token[=\s]+([^\s]+)/i);
  if (!portMatch || !tokenMatch) return null;
  return { port: Number(portMatch[1]), password: tokenMatch[1].replace(/^"|"$/g, ""), protocol: "https", source: "startup_args" };
}
function connectionFromEnv(env = process.env) {
  if (env.RIOT_LCU_PORT && env.RIOT_REMOTING_AUTH_TOKEN) return { port: Number(env.RIOT_LCU_PORT), password: env.RIOT_REMOTING_AUTH_TOKEN, protocol: "https", source: "environment" };
  return null;
}
function findCachedLcuPort(roots = []) {
  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue;
    try {
      const files = fs.readdirSync(root, { recursive: true });
      for (const file of files) {
        const full = require('path').join(root, file);
        if (!/\.log$|\.ldb$|CURRENT$/.test(file) || !fs.statSync(full).isFile()) continue;
        const text = fs.readFileSync(full);
        const matches = text.toString('latin1').match(/https?:\/\/127\.0\.0\.1:(\d{4,5})/g) || [];
        for (const match of matches.reverse()) { const port = Number(match.match(/(\d{4,5})$/)[1]); if (port >= 1000 && port <= 65535) return { port, source: 'client_cache', protocol: 'https' }; }
      }
    } catch {}
  }
  return null;
}
function queryProcessCommandLine(name) {
  return new Promise(resolve => {
    const script = "Get-CimInstance Win32_Process -Filter \"Name='" + name + "'\" | Select-Object -ExpandProperty CommandLine";
    execFile('powershell.exe', ['-NoProfile','-NonInteractive','-Command',script], { windowsHide: true, timeout: 2500 }, (error, stdout) => resolve(error ? null : String(stdout || '').trim() || null));
  });
}
// 国服 WeGame 会同时启动 LeagueClient.exe 与 RiotClientServices.exe，两者 --app-port 不同：
// 前者是 League 客户端 API，后者是 Riot Client（/lol-gameflow 会返回 404）。
// 必须优先查 LeagueClient.exe，只有它完全查不到时才退回 RiotClientServices。
async function findClientCommandLine() {
  const league = await queryProcessCommandLine('LeagueClient.exe');
  if (league) return league;
  return queryProcessCommandLine('RiotClientServices.exe');
}
// --- Ux 日志发现：国服不写 lockfile、WMI 也拿不到 CommandLine 时，日志里的启动参数是唯一可靠来源 ---
// 日志可能很大（真实 Ux 日志 900KB+），但启动参数固定在前几行；
// 只读头部 128KB，避免旧实现只读尾部 96KB 时漏掉第 8 行的 Command line arguments。
function readHead(file, bytes = 128 * 1024) {
  const { statSync, openSync, readSync, closeSync } = fs;
  const stat = statSync(file);
  const length = Math.min(bytes, stat.size);
  if (!length) return '';
  const buf = Buffer.alloc(length);
  const fd = openSync(file, 'r');
  try { readSync(fd, buf, 0, length, 0); return buf.toString('utf8'); }
  finally { closeSync(fd); }
}
function commandLineScope(source) {
  const all = String(source || '').split(/\r?\n/);
  const marked = all.filter(line => /Command line arguments:/i.test(line));
  if (marked.length) return marked.join('\n');
  // 兼容没有 "Command line arguments:" 标记的国服日志：只取同时含 --app-port 与
  // --remoting-auth-token 的行；Cef CommandLine 是调试端口的诱饵行，必须排除。
  return all.filter(line => !/Cef CommandLine/i.test(line) && /--app-port(?:=|\s)/i.test(line) && /--remoting-auth-token/i.test(line)).join('\n');
}
function parseUxLog(text) {
  const source = String(text || '');
  const scope = commandLineScope(source);
  // 只认 --app-port，避免把 --riotclient-app-port 或 Cef 调试端口误当游戏端口。
  const tokens = [...scope.matchAll(/--remoting-auth-token(?:=|\s+)"?([^\s"']+)"?/g)];
  const ports = [...scope.matchAll(/--app-port(?:=|\s+)"?(\d+)"?/g)];
  if (!tokens.length || !ports.length) return null;
  const password = tokens[tokens.length - 1][1].replace(/^"|"$/g, '');
  const port = Number(ports[ports.length - 1][1]);
  if (!Number.isFinite(port) || !password) return null;
  return { port, password, protocol: 'https', source: 'ux_log' };
}
function leagueClientDirFromProcess() {
  return new Promise(resolve => {
    const script = "(Get-Process LeagueClient -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path)";
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 2000 }, (error, stdout) => {
      const exe = String(stdout || '').trim().split(/\r?\n/)[0];
      resolve(!error && exe ? require('path').dirname(exe) : null);
    });
  });
}
// 国服 WeGame / 腾讯游戏 / 国际服 Riot 的常见安装目录。
// 注意：WeGame 的「英雄联盟（含经典模式）」是常见默认目录名，不能只配「英雄联盟」。
const DEFAULT_CLIENT_DIRS = [
  'D:/WeGameApps/英雄联盟（含经典模式）/LeagueClient',
  'D:/WeGameApps/英雄联盟/LeagueClient',
  'C:/WeGameApps/英雄联盟（含经典模式）/LeagueClient',
  'C:/WeGameApps/英雄联盟/LeagueClient',
  'E:/WeGameApps/英雄联盟（含经典模式）/LeagueClient',
  'E:/WeGameApps/英雄联盟/LeagueClient',
  'C:/Program Files (x86)/腾讯游戏/英雄联盟/LeagueClient',
  'C:/Program Files/腾讯游戏/英雄联盟/LeagueClient',
  'D:/Program Files (x86)/腾讯游戏/英雄联盟/LeagueClient',
  'D:/Program Files/腾讯游戏/英雄联盟/LeagueClient',
  'C:/腾讯游戏/英雄联盟/LeagueClient',
  'D:/腾讯游戏/英雄联盟/LeagueClient',
  'E:/腾讯游戏/英雄联盟/LeagueClient',
  'C:/Riot Games/League of Legends/LeagueClient',
  'D:/Riot Games/League of Legends/LeagueClient',
  'E:/Riot Games/League of Legends/LeagueClient'
];
let cachedClientDirs = null;
let resolvingClientDirs = null;
function isDirectory(dir) { try { return fs.statSync(dir).isDirectory(); } catch { return false; } }
// 已知安装路径优先，命中就不必去问 PowerShell（进程查询要 1~2 秒）。
// 已知路径全部不存在、进程也拿不到 Path（客户端以管理员启动时 WMI 可能不返回 Path）时的兜底：
// 浅扫盘符根目录，只认与英雄联盟/WeGame/腾讯游戏/Riot 相关的目录，避免全盘遍历。
function findClientDirsOnDrives(drives = ["C:", "D:", "E:", "F:", "G:"]) {
  const found = [];
  const nested = ["", "/LeagueClient", "/英雄联盟/LeagueClient", "/英雄联盟（含经典模式）/LeagueClient"];
  for (const drive of drives) {
    const root = drive + "/";
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const name = entry.name.toLowerCase();
      const bases = [];
      if (/program files/i.test(entry.name)) {
        let children = [];
        try { children = fs.readdirSync(root + entry.name, { withFileTypes: true }); } catch { continue; }
        for (const child of children) {
          if (!child.isDirectory()) continue;
          if (/腾讯游戏|wegame|英雄联盟|league|riot/i.test(child.name)) bases.push(root + entry.name + "/" + child.name);
        }
      } else if (/wegame|腾讯游戏|英雄联盟|league of legends|riot games/i.test(entry.name)) {
        bases.push(root + entry.name);
      }
      for (const base of bases) {
        for (const sub of nested) if (isDirectory(base + sub)) found.push(base + sub);
      }
    }
  }
  return [...new Set(found)];
}
async function resolveClientDirs(options = {}) {
  if (cachedClientDirs) return cachedClientDirs;
  if (resolvingClientDirs) return resolvingClientDirs;
  resolvingClientDirs = (async () => {
    const fixed = [];
    for (const key of ['RIOT_LEAGUE_CLIENT_DIR', 'LEAGUE_CLIENT_DIR', 'LOL_CLIENT_DIR']) if (process.env[key]) fixed.push(process.env[key]);
    if (options.clientDir) fixed.push(options.clientDir);
    const known = [...new Set([...fixed, ...DEFAULT_CLIENT_DIRS].filter(Boolean))].filter(isDirectory);
    if (known.length) return (cachedClientDirs = known);
    const fromProcess = await leagueClientDirFromProcess();
    const scanned = findClientDirsOnDrives();
    return (cachedClientDirs = [...new Set([fromProcess, ...scanned].filter(Boolean))].filter(isDirectory));
  })();
  try { return await resolvingClientDirs; } finally { resolvingClientDirs = null; }
}
async function findUxLogConnections(options = {}) {
  const dirs = options.dirs || await resolveClientDirs(options);
  const found = [];
  for (const dir of dirs) {
    let names = [];
    try { names = fs.readdirSync(dir).filter(name => /(?:^|_)LeagueClientUx\.log$/i.test(name)); } catch { continue; }
    const ranked = names.map(name => {
      const full = require('path').join(dir, name);
      let mtime = 0;
      try { mtime = fs.statSync(full).mtimeMs; } catch {}
      return { full, mtime };
    }).sort((a, b) => b.mtime - a.mtime);
    for (const item of ranked.slice(0, 5)) {
      let parsed = null;
      try { parsed = parseUxLog(readHead(item.full)); } catch { continue; }
      if (parsed) { parsed.logPath = item.full; parsed.logMtime = item.mtime; found.push(parsed); break; }
    }
  }
  return found.sort((a, b) => b.logMtime - a.logMtime);
}
async function firstReachable(candidates) {
  for (const candidate of candidates) {
    try {
      const auth = Buffer.from(`riot:${candidate.password}`).toString('base64');
      await requestJson(`https://127.0.0.1:${candidate.port}/lol-gameflow/v1/gameflow-phase`, { headers: { Authorization: `Basic ${auth}` }, timeout: 900 });
      return candidate;
    } catch {}
  }
  return null;
}
function traceEntry(trace, step, status, detail) {
  trace.push({ step, status, detail: detail == null ? '' : String(detail) });
}
// 返回 { connection, trace }：trace 记录每一级发现结果，供控台数据源面板与诊断报告显示「卡在哪一步」。
async function discoverLcuConnectionDetailed(options = {}) {
  const trace = [];
  const args = options.commandLine || process.env.RIOT_CLIENT_COMMAND_LINE;
  if (args) {
    const parsed = parseRiotClientArgs(args);
    traceEntry(trace, '启动参数', parsed ? 'hit' : 'miss', parsed ? '--app-port=' + parsed.port : '命令行中没有合法的 --app-port 与 --remoting-auth-token');
    return { connection: parsed, trace };
  }
  traceEntry(trace, '启动参数', 'miss', '未提供 RIOT_CLIENT_COMMAND_LINE');
  const env = connectionFromEnv(options.env || process.env);
  traceEntry(trace, '环境变量', env ? 'hit' : 'miss', env ? 'RIOT_LCU_PORT=' + env.port : 'RIOT_LCU_PORT / RIOT_REMOTING_AUTH_TOKEN 未设置');
  if (env) return { connection: env, trace };
  let dirs = options.dirs;
  if (!dirs) { try { dirs = await resolveClientDirs(options); } catch { dirs = []; } }
  traceEntry(trace, '客户端目录', dirs && dirs.length ? 'hit' : 'miss', dirs && dirs.length ? dirs.join(' | ') : '未找到 LeagueClient 安装目录（已查常见路径与盘符浅扫）');
  const uxConnections = await findUxLogConnections({ ...options, dirs: dirs || [] });
  traceEntry(trace, 'Ux 日志', uxConnections.length ? 'hit' : 'miss', uxConnections.length ? uxConnections.map(c => (c.logPath || 'Ux日志') + ' → 端口 ' + c.port).join(' | ') : '没有找到带 --app-port 的 LeagueClientUx.log');
  if (uxConnections.length) {
    const alive = await firstReachable(uxConnections);
    traceEntry(trace, 'Ux 端口连通性', alive ? 'hit' : 'warn', alive ? '端口 ' + alive.port + ' 可访问' : '日志中的端口当前均不可访问（客户端可能已重启）');
    return { connection: alive || uxConnections[0], trace };
  }
  const commandLine = await findClientCommandLine();
  const fromArgs = parseRiotClientArgs(commandLine);
  traceEntry(trace, '进程命令行', fromArgs ? 'hit' : 'miss', fromArgs ? '--app-port=' + fromArgs.port : '未从 LeagueClient.exe / RiotClientServices.exe 读到启动参数（客户端管理员运行时本程序也需管理员权限）');
  if (fromArgs) return { connection: fromArgs, trace };
  const cacheRoots = [
    (process.env.LOCALAPPDATA || '') + '/Riot Games/League of Legends/Cache/Local Storage/leveldb',
    (process.env.APPDATA || '') + '/Riot Games/League of Legends/Cache/Local Storage/leveldb'
  ];
  const cached = findCachedLcuPort(cacheRoots);
  traceEntry(trace, '客户端缓存', cached ? 'hit' : 'miss', cached ? '端口 ' + cached.port : '未在 leveldb 缓存中找到 https://127.0.0.1:<port>');
  return { connection: cached, trace };
}
async function discoverLcuConnection(options = {}) {
  const result = await discoverLcuConnectionDetailed(options);
  return result.connection;
}
module.exports.manualLcuConnection = manualLcuConnection;
module.exports.parseManualLcuInput = parseManualLcuInput;
module.exports.parseRiotClientArgs = parseRiotClientArgs;
module.exports.connectionFromEnv = connectionFromEnv;
module.exports.findClientCommandLine = findClientCommandLine;
module.exports.discoverLcuConnection = discoverLcuConnection;
module.exports.discoverLcuConnectionDetailed = discoverLcuConnectionDetailed;
module.exports.findClientDirsOnDrives = findClientDirsOnDrives;
module.exports.findCachedLcuPort = findCachedLcuPort;
module.exports.parseUxLog = parseUxLog;
module.exports.readHead = readHead;
module.exports.findUxLogConnections = findUxLogConnections;
module.exports.resolveClientDirs = resolveClientDirs;

async function probeLcuConnection(input, options = {}) {
  let connection = null;
  if (input && typeof input === "object" && input.port) connection = input;
  if (!connection && options.commandLine) connection = parseRiotClientArgs(options.commandLine);
  if (!connection && process.env.RIOT_CLIENT_COMMAND_LINE) connection = parseRiotClientArgs(process.env.RIOT_CLIENT_COMMAND_LINE);
  if (!connection) connection = connectionFromEnv(options.env || process.env);
  if (!connection && typeof input === "string") connection = readRiotLockfile(input);
  if (!connection) return { ok: false, source: "lcu", reason: "connection_details_not_found" };
  try {
    const auth = Buffer.from(`riot:${connection.password}`).toString("base64");
    const phase = await requestJson(`https://127.0.0.1:${connection.port}/lol-gameflow/v1/gameflow-phase`, { headers: { Authorization: `Basic ${auth}` } });
    return { ok: true, source: "lcu", phase, port: connection.port, discovery: connection.source || "lockfile" };
  } catch (e) {
    const message = e && e.message ? e.message : "unknown";
    let hint = "";
    if (/HTTP 404/.test(message)) hint = "端口有响应但不是 League 客户端 API（常见于误用了 Riot Client 端口）；请确认游戏客户端已启动并点「重新探测数据源」。";
    else if (/HTTP 401|HTTP 403/.test(message)) hint = "认证失败：remoting-auth-token 与当前客户端不匹配，重启客户端后重试。";
    else if (/ECONNREFUSED/i.test(message)) hint = "端口拒绝连接：发现的端口已过期，客户端可能重启过。";
    else if (/certificate|SSL|TLS/i.test(message)) hint = "TLS 握手失败：该端口可能不是 LCU。";
    return { ok: false, source: "lcu", reason: message, hint, port: connection.port, discovery: connection.source || "lockfile" };
  }
}
module.exports.probeLcu = probeLcuConnection;

async function fetchLcuJson(connection, endpoint) {
  const auth = Buffer.from(`riot:${connection.password}`).toString('base64');
  return requestJson(`https://127.0.0.1:${connection.port}${endpoint}`, { headers: { Authorization: `Basic ${auth}` }, timeout: 1800 });
}
module.exports.fetchLcuJson = fetchLcuJson;
