'use strict';

// 诊断报告：把「LCU 为什么连不上」需要的信息一次性收集成文本，方便用户直接发给开发者。
// 只包含本机路径/端口/进程名，不输出 remoting-auth-token、cookie 或密码。
const os = require('os');
const { execFile } = require('child_process');

function readAppVersion() {
  try { return require('../package.json').version; } catch { return 'unknown'; }
}

const TRACE_LABELS = { hit: '命中', miss: '未命中', warn: '警告' };

function formatTrace(trace) {
  if (!Array.isArray(trace) || trace.length === 0) return ['  （本次运行尚未执行连接发现）'];
  return trace.map(item => {
    const label = TRACE_LABELS[item && item.status] || '信息';
    return '  [' + label + '] ' + String((item && item.step) || '?') + '：' + String((item && item.detail) || '');
  });
}

function formatDiagnostics(input = {}) {
  const lines = [];
  const lcu = input.lcu || {};
  const probe = input.probe || null;
  const obs = input.obs || {};
  const state = input.state || {};
  lines.push('Khada Jhin 诊断报告');
  lines.push('生成时间：' + (input.generatedAt || new Date().toISOString()));
  lines.push('应用版本：' + (input.appVersion || 'unknown'));
  lines.push('本地服务：http://127.0.0.1:' + (input.port == null ? '?' : input.port));
  lines.push('系统：' + [input.platform, input.osType, input.osRelease, input.arch].filter(Boolean).join(' / '));
  lines.push('运行时：Node ' + (input.nodeVersion || process.version) + (input.electronVersion ? ' / Electron ' + input.electronVersion : ''));
  if (input.dataDir) lines.push('数据目录：' + input.dataDir);
  lines.push('');
  lines.push('== League 客户端（LCU）==');
  lines.push('状态：' + (lcu.connected ? '已连接' : '未连接'));
  if (lcu.config) {
    lines.push('连接模式：' + (lcu.config.mode === 'manual' ? '手动' : '自动'));
    if (lcu.config.mode === 'manual') {
      if (lcu.config.lockfilePath) lines.push('手动 lockfile：' + lcu.config.lockfilePath);
      if (lcu.config.port) lines.push('手动端口：' + lcu.config.port);
      lines.push('手动 token：' + (lcu.config.hasToken ? '已设置（不输出）' : '未设置'));
    }
  }
  lines.push('发现方式：' + (lcu.discovery || '无'));
  lines.push('端口：' + (lcu.port == null ? '无' : lcu.port));
  if (lcu.stage) lines.push('卡在：' + lcu.stage);
  if (lcu.lastError) lines.push('最近错误：' + lcu.lastError);
  if (probe) {
    lines.push('探测结果：' + (probe.ok ? '成功' : '失败') + (probe.reason ? '（' + probe.reason + '）' : ''));
    if (probe.phase) lines.push('游戏阶段：' + probe.phase);
    if (probe.hint) lines.push('提示：' + probe.hint);
  }
  lines.push('发现过程：');
  lines.push.apply(lines, formatTrace(input.trace));
  lines.push('');
  lines.push('== OBS ==');
  lines.push('状态：' + (obs.connected ? '已连接' : '未连接'));
  if (obs.url) lines.push('地址：' + obs.url);
  lines.push('');
  lines.push('== 应用状态 ==');
  lines.push('模式：' + (state.mode || '?') + ' · 阶段：' + (state.phase || '?') + ' · 玩家：' + (state.players == null ? '?' : state.players));
  if (state.gameTime != null) lines.push('游戏时间：' + state.gameTime + 's');
  lines.push('');
  lines.push('== 环境变量 ==');
  const env = input.env || {};
  lines.push('RIOT_LCU_PORT：' + (env.RIOT_LCU_PORT ? '已设置（' + env.RIOT_LCU_PORT + '）' : '未设置'));
  lines.push('RIOT_REMOTING_AUTH_TOKEN：' + (env.RIOT_REMOTING_AUTH_TOKEN ? '已设置' : '未设置'));
  lines.push('RIOT_LOCKFILE：' + (env.RIOT_LOCKFILE ? env.RIOT_LOCKFILE : '未设置'));
  lines.push('RB_DATA_DIR：' + (env.RB_DATA_DIR ? env.RB_DATA_DIR : '未设置'));
  lines.push('');
  lines.push('== 相关进程 ==');
  lines.push(input.processes ? String(input.processes) : '（未采集）');
  lines.push('');
  lines.push('提示：如果 LCU 显示「HTTP 404 / 端口有响应但不是 League 客户端 API」，通常是发现到了 Riot Client 的端口。请先完全退出 Riot Client 与游戏客户端，再重新启动游戏客户端，然后点「重新探测数据源」。');
  return lines.join('\n');
}

function collectProcessList() {
  return new Promise(resolve => {
    if (process.platform !== 'win32') { resolve('（仅 Windows 支持进程列表）'); return; }
    const script = "Get-CimInstance Win32_Process -Filter \"Name='LeagueClient.exe' OR Name='LeagueClientUx.exe' OR Name='RiotClientServices.exe' OR Name='WeGame.exe'\" | Select-Object Name,ProcessId,Path | Format-Table -AutoSize | Out-String -Width 240";
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 4000 }, (error, stdout) => {
      if (error) { resolve('（查询进程失败：' + error.message + '）'); return; }
      const text = String(stdout || '').trim();
      resolve(text || '（没有找到 LeagueClient / RiotClientServices / WeGame 进程）');
    });
  });
}

async function buildDiagnostics(options = {}) {
  const state = options.state || {};
  const live = state.live || {};
  const lcu = live.lcu || {};
  const obs = state.obs || {};
  return formatDiagnostics({
    generatedAt: new Date().toISOString(),
    appVersion: options.appVersion || readAppVersion(),
    port: options.port,
    platform: process.platform,
    osType: os.type(),
    osRelease: os.release(),
    arch: process.arch,
    nodeVersion: process.version,
    electronVersion: (process.versions && process.versions.electron) || '',
    dataDir: options.dataDir,
    lcu: { connected: !!lcu.connected, discovery: lcu.discovery, port: lcu.port, lastError: lcu.lastError, stage: options.stage, config: options.lcuConfig },
    probe: options.probe,
    trace: options.trace,
    obs: { connected: !!(obs && obs.connected), url: options.obsUrl },
    state: { mode: state.mode, phase: state.phase, players: Array.isArray(state.players) ? state.players.length : null, gameTime: state.gameTime },
    env: {
      RIOT_LCU_PORT: process.env.RIOT_LCU_PORT || '',
      RIOT_REMOTING_AUTH_TOKEN: process.env.RIOT_REMOTING_AUTH_TOKEN || '',
      RIOT_LOCKFILE: process.env.RIOT_LOCKFILE || '',
      RB_DATA_DIR: process.env.RB_DATA_DIR || ''
    },
    processes: await collectProcessList()
  });
}

module.exports = { formatDiagnostics, formatTrace, collectProcessList, buildDiagnostics, readAppVersion };
