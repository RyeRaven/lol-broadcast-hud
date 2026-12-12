'use strict';

// Khada Jhin 本地服务：HTTP 路由、SSE 推送、LCU / Live Client 轮询与状态更新。
// 页面 HTML 在 src/pages/，状态与 mock 数据在 src/app-state.js。
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { requestJson, probeLcu, probeLiveClient, fetchLcuJson, discoverLcuConnection, discoverLcuConnectionDetailed, manualLcuConnection, parseManualLcuInput, findClientCommandLine, parseRiotClientArgs, dataDragonUrl } = require('./data-sources');
const { normalizeDraftSession } = require('./draft');
const { loadChampionIndex } = require('./champions');
const { DEFAULT_VERSION, CHAMPION_TABLE } = require('./assets');
const { normalizeLiveState, readEvents, loadItemIndex, createLcuConnectionManager, createLiveClientWatchdog, createObjectiveLedger } = require('./live-data');
const { applyPixelBarsAvailability, applyProtocolAvailability, applyEconOcrAvailability } = require('./data-capability');
const { buildTimeline, latestTimeline } = require('./timeline');
const { buildHighlights, latestHighlights, handleHighlightsApi, MAX_HIGHLIGHTS } = require('./highlights');
const { createDirectorEngine, handleDirectorApi } = require('./director');
const replay = require('./replay');
const { buildPostGame } = require('./post-game');
const { parseTimelineGold, parseTimelineGoldPlayers, buildGoldTimelineFromSamples } = require('./gold-timeline');
const { ObsClient, handleObsApi, startObsAutoConnect } = require('./obs');
const { createPixelBarStore, handlePixelBarsApi, applyBarsToPlayers } = require('./pixel-bars');
const { createEconOcrStore, handleEconOcrApi, applyEconOcrToPlayers } = require('./econ-ocr');
const { createOcrSupervisor } = require('./ocr-supervisor');
const { parseRoflResult, buildRoflPostGame } = require('./rofl-result');
const { buildDiagnostics } = require('./diagnostics');
const { createProtocolFeedStore, handleProtocolFeedApi, applyProtocolToPlayers, protocolPresence, isExactField, isDecodedField, decodedPrecision } = require('./protocol-feed');
const { state, saveConfig, createMockPlayers, getObsConfig, setObsConfig, getLcuConfig, publicLcuConfig, setLcuConfig, handleBroadcastCueApi, applyBroadcastCue, dataDir } = require('./app-state');
const { readBroadcastConfig, saveBroadcastConfig, handleBroadcastConfigApi } = require('./broadcast-config');
const seriesStore = require('./series');

// 回放上传（rofl）：观战位拿不到 LCU 战报端点（games / game-timelines 对观战局全 404），
// 局内下载的 .rofl 文件尾部带完整赛后统计。POST /api/replay-result?gameId=<id> 导入真值，
// GET /api/replay-result/status 查看最近一次导入。
const REPLAY_RESULT_MAX_BYTES = 64 * 1024 * 1024;
function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        const error = new Error('body_too_large');
        error.code = 'body_too_large';
        error.statusCode = 413;
        req.destroy();
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => {
      const error = new Error('body_read_failed');
      error.code = 'body_read_failed';
      error.statusCode = 400;
      reject(error);
    });
  });
}
async function handleReplayResultApi(req, res, url, { json, broadcast }) {
  if (url.pathname === '/api/replay-result/status') {
    if (req.method !== 'GET') { json(res, 405, { error: 'method_not_allowed' }); return; }
    const imported = state.replayResult;
    json(res, 200, imported
      ? { active: true, at: imported.at, gameVersion: imported.gameVersion, players: imported.players, winSide: imported.winSide }
      : { active: false });
    return;
  }
  if (req.method !== 'POST') { json(res, 405, { error: 'method_not_allowed' }); return; }
  const remote = String(req.socket && req.socket.remoteAddress || '');
  if (!(remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1')) { json(res, 403, { error: 'forbidden_source' }); return; }
  let body;
  try { body = await readRawBody(req, REPLAY_RESULT_MAX_BYTES); }
  catch (error) { json(res, error.statusCode || 400, { error: error.code || 'bad_request' }); return; }
  let parsed;
  try { parsed = parseRoflResult(body); }
  catch (error) { json(res, 400, { error: error.code || 'invalid_replay' }); return; }
  let roflPostGame;
  try { roflPostGame = buildRoflPostGame(parsed); }
  catch (error) { json(res, 400, { error: error.code || 'invalid_replay' }); return; }
  const prev = state.postGame;
  const gameId = url.searchParams.get('gameId') || null;
  const sameGame = state.mode === 'live' && gameId && prev?.gameId && String(prev.gameId) === gameId;
  // Unknown identity cannot establish that BP, OCR or MVP belong to this file.
  if (!sameGame) {
    resetLiveGameData();
    resetDraftState();
    state.live.draft = { source: 'lcu', parsed: false, actions: 0 };
  }
  state.mode = 'live';
  state.phase = 'post_game';
  state.postGame = {
    ...roflPostGame, gameId,
    gameMode: sameGame ? prev.gameMode || '' : '',
    capturedAt: Date.now()
  };
  state.replayResult = { at: Date.now(), gameVersion: parsed.gameVersion, gameLengthMs: parsed.gameLengthMs, winSide: roflPostGame.winSide, players: roflPostGame.players.length };
  // 与 EOG / 冻结路径同构：赛后页与 HUD 顶栏聚合数一起换成回放真值。
  state.players = roflPostGame.players;
  state.gameTime = Math.floor(roflPostGame.gameLength) || state.gameTime;
  for (const side of ['blue', 'red']) {
    Object.assign(state[side], roflPostGame[side]);
    state[side].gold = roflPostGame.teams[side].players.reduce((sum,p) => sum + p.gold, 0);
  }
  // 经济差曲线补真值：先清掉上一局残留，再用赛中 OCR 记录兜底填充（观战位 LCU 战报 404），
  // 最后按 gameId 拉 LCU timeline（局后 ~30 分钟窗口才可读），成功时覆盖 OCR 兜底版。
  if (sameGame) attachRecordedGoldTimeline();
  void fetchGoldTimeline(state.postGame.gameId);
  broadcast();
  json(res, 200, { ok: true, winSide: roflPostGame.winSide, players: roflPostGame.players.length, gameVersion: parsed.gameVersion });
}
const mockDemo = require('./mock-demo');
state.series = seriesStore.snapshot();
// 模拟模式是独立的一套数据：系列赛放内存（退出即丢）、赛事配置走 data/mock/broadcast.json、
// 剧本由那份配置生成。真实战绩与真实配置在模拟模式里一个字节都不会被写到。
const mockSeriesStore = seriesStore.createStore({ filePath: null });
function dataDirPath() {
  return process.env.RB_DATA_DIR
    ? path.join(path.resolve(process.env.RB_DATA_DIR), 'data')
    : path.join(__dirname, '..', 'data');
}
function mockConfigPath() {
  return process.env.RB_MOCK_CONFIG || path.join(dataDirPath(), 'mock', 'broadcast.json');
}
function readMockConfig() {
  try { return readBroadcastConfig(mockConfigPath()); } catch (error) { return null; }
}
function activeSeriesStore() {
  return state.mode === 'mock' ? mockSeriesStore : seriesStore;
}
// 演示剧本状态（mock 模式）：默认自动播放，控台可暂停 / 重播 / 调速。
state.demo = { playing: state.mode === 'mock', speed: 1, elapsed: 0, stage: 'lobby', progress: 0 };
const { handleLogoUploadApi } = require('./uploads');
const { overlayPage, OVERLAY_TYPES } = require('./pages/overlays');
const { consolePage } = require('./pages/console');
const { bpBroadcastPage } = require('./pages/bp-broadcast');
const { hudBroadcastPage } = require('./pages/hud-broadcast');
const { hudCalibratePage, handleHudCalibApi } = require('./pages/hud-calibrate');
const { hudEditorPage, handleHudLayoutApi } = require('./pages/hud-editor');
const { resultBroadcastPage, transitionPage } = require('./pages/result-broadcast');
const { mvpBroadcastPage } = require('./pages/mvp-broadcast');
const { stageBroadcastPage } = require('./pages/stage-broadcast');
const { notFoundPage } = require('./pages/not-found');

const PORT = Number(process.env.PORT || 3210);
const LIVE_CLIENT_URL = process.env.LIVE_CLIENT_URL || 'https://127.0.0.1:2999';
const clients = new Set();
const MAX_SSE_CLIENTS = 500;
const publicDir = path.join(__dirname, '..', 'public');

// 进程级兜底：任何遗漏的 Promise 链（如请求体读取失败）或同步异常都只记日志，绝不退出进程。
// 直播中进程退出会让所有 OBS overlay 同时断流，代价远高于单个请求失败；这里只记录 message，
// 不打印 error 对象本身，避免把连接凭据之类的敏感字段写进日志。
process.on('unhandledRejection', reason => {
  const message = reason && reason.message ? reason.message : String(reason);
  console.error('[unhandledRejection]', message);
});
process.on('uncaughtException', error => {
  const message = error && error.message ? error.message : String(error);
  console.error('[uncaughtException]', message);
});

const obs = new ObsClient();
// 像素读条（t23）：同机独立进程经 POST /api/pixel-bars 喂进来的百分比读数。
// 超过 2000ms 没更新就失效（store 内部判 stale），归一化时对应字段回 null。
const pixelBars = createPixelBarStore();
// 协议流（t30）：同机解码器（0xdd 关键帧）经 POST /api/protocol-feed 喂进来的逐玩家精确读数。
// 与像素读条同样的时效规则：超过 2000ms 没更新就整体失效，绝不让上一包冒充当前值。
const protocolFeed = createProtocolFeedStore();
// 屏幕经济面板 OCR：同机解析进程经 POST /api/econ-ocr 喂进来的逐玩家总金币真值。
const econOcrStore = createEconOcrStore();
// 赛中经济曲线记录：观战位赛后拿不到 LCU 战报（games/timelines 全 404），观赛流程里
// 经济差曲线的真值来源只能是赛中 OCR。每次 OCR 新鲜上报采一份十人金币（LCDA gameTime
// 为时间基准），赛后组装成与 parseTimelineGold 同构的序列（attachRecordedGoldTimeline）。
// 生命周期与 objectiveLedger 同款：resetLiveGameData 随新局清空；JSONL 只做调试存档，不回读。
const ECON_CURVE_PATH = path.join(__dirname, '..', '.tmp', 'econ-curve.jsonl');
let econCurveSamples = [];
let econCurveRoster = null;
function appendEconCurveLine(line) {
  try {
    fs.mkdirSync(path.dirname(ECON_CURVE_PATH), { recursive: true });
    fs.appendFileSync(ECON_CURVE_PATH, JSON.stringify(line) + '\n');
  } catch { /* 存档失败不影响主链路 */ }
}
// 初始态与像素读条对齐：没有有效包时页面必须显式降级，不能靠「字段不存在」蒙混。
state.protocolFeed = { active: false, updatedAt: null, stale: false };
state.econOcr = { active: false, updatedAt: null, stale: false };
// 采集脚本托管：安装版（Electron 壳注入 RB_OCR_SUPERVISE=1）自动拉起 hp_bars / econ_ocr
// 两个 worker 并在崩溃时按指数退避重启；开发/测试直跑 node src/main.js 默认关闭。
const ocrSupervisor = createOcrSupervisor({ state, port: PORT, getObsConfig, broadcast, dataDir });
ocrSupervisor.start();
process.on('exit', () => ocrSupervisor.stopAll());
let championIndex = null;
state.obs = obs.snapshot();
state.timeline = [];
state.highlights = [];
state.broadcastConfig = readBroadcastConfig();
// 自动导播引擎在每次 broadcast 前评估 highlights / phase，触发时复用广播 cue 的内部函数。
const directorEngine = createDirectorEngine({ config: state.director, initialPhase: state.phase });

// :2999 在游戏结束瞬间关闭，所以局内每秒冻结一份快照，结算时拿它兜底。
let frozenSnapshot = null;
const liveClientWatchdog = createLiveClientWatchdog();
loadChampionIndex().then(index => { championIndex = index; state.patch = (index && index.version) || DEFAULT_VERSION; }).catch(() => {});
loadItemIndex().catch(() => {});

// 客户端重启会换端口和 token：请求失败时缓存立即失效，下一轮轮询（1.2s）重新发现；
// 只有发现本身失败才做 4 秒退避，避免反复拉起 PowerShell。
// 每次连接发现都留一份 trace，控台「数据源」面板与诊断报告据此显示卡在哪一步。
let lastLcuDiscovery = null;
const lcuConnections = createLcuConnectionManager({
  discover: async () => {
    const lcuConfig = getLcuConfig();
    if (lcuConfig.mode === 'manual') {
      const manual = manualLcuConnection(lcuConfig);
      lastLcuDiscovery = {
        at: Date.now(),
        trace: [{
          step: '手动配置',
          status: manual.connection ? 'hit' : 'miss',
          detail: manual.connection ? ('端口 ' + manual.connection.port + ' · ' + manual.connection.source) : manual.reason
        }],
        connection: manual.connection || null,
        manualReason: manual.reason || null
      };
      return manual.connection;
    }
    const detail = await discoverLcuConnectionDetailed();
    lastLcuDiscovery = { at: Date.now(), trace: detail.trace || [], connection: detail.connection || null };
    return detail.connection;
  }
});
const getLcuConnection = force => lcuConnections.get(force);
function championLabel(championId) {
  const numeric = Number(championId);
  if (!numeric) return '';
  const name = championIndex && typeof championIndex.name === 'function' ? championIndex.name(numeric) : '';
  return name || '#' + numeric;
}
// participantId → 选手标签（英雄/名字）。eog 不暴露 participantId 时映射为空，
// 赛后页只画线不写名；绝不按顺序猜（队伍内出场顺序 ≠ participantId）。
function rosterByParticipantId(postGame) {
  const map = Object.create(null);
  const players = postGame && Array.isArray(postGame.players) ? postGame.players : [];
  for (const p of players) {
    const id = Number(p && p.participantId);
    if (!id || id < 1 || id > 10 || map[id]) continue;
    map[id] = { champion: p.champion || '', name: p.name || '' };
  }
  return map;
}

// 赛后经济差曲线：异步拉取本局 timeline（LCU），解析成蓝/红每分钟总经济后写入 state 供页面透传。
// 拉取失败或数据缺失时保持 null，赛后页自动回退演示曲线，不阻塞结算窗口。
async function fetchGoldTimeline(gameId) {
  if (!gameId) return;
  const owner = state.postGame;
  try {
    const connection = await getLcuConnection();
    if (!connection) return;
    const timeline = await fetchLcuJson(connection, '/lol-match-history/v1/game-timelines/' + gameId);
    if (state.postGame !== owner) return;
    const parsed = parseTimelineGold(timeline);
    if (parsed && parsed.length) {
      state.goldTimeline = parsed;
      broadcast();
    }
    // 逐人金币真值（每 60s 一帧、全 10 人），赛后页画逐人曲线；拿不到时保持 null → 页面演示曲线。
    const playerSeries = parseTimelineGoldPlayers(timeline, rosterByParticipantId(state.postGame));
    if (playerSeries && playerSeries.length) {
      state.goldPlayers = playerSeries;
      broadcast();
    }
  } catch (error) {
    // timeline 只在赛后窗口短期可读，失败即放弃（保持 null → 页面演示曲线）。
  }
}

// 赛后经济差曲线兜底：LCU timeline 拿不到（观战位战报 404 / 缺 gameId）时，
// 用赛中 OCR 记录组装真值曲线。LCU 版是官方逐分钟帧、更精确，所以只做兜底填充——
// fetchGoldTimeline 成功时会覆盖本结果（异步后到，晚写赢）。
function attachRecordedGoldTimeline() {
  if (Array.isArray(state.goldTimeline) && state.goldTimeline.length) return;
  const sides = Array.isArray(econCurveRoster) && econCurveRoster.length === 10
    ? econCurveRoster.map(r => r.team)
    : null;
  const built = buildGoldTimelineFromSamples(econCurveSamples, sides);
  if (built && built.length) {
    state.goldTimeline = built;
    broadcast();
  }
}

// :2999 断流时没有 eog 可拉，直接用最后一帧 frozenSnapshot 生成赛后数据。
function enterPostGameFromFrozen() {
  if (state.postGame) return true;
  if (!frozenSnapshot) return false;
  let postGame = null;
  try { postGame = buildPostGame({ eog: null, frozen: frozenSnapshot, championLabel }); } catch { postGame = null; }
  if (!postGame) return false;
  state.mode = 'live'; state.phase = 'post_game'; state.postGame = { ...postGame, capturedAt: Date.now() }; state.players = postGame.players;
  state.gameTime = Math.floor(postGame.gameLength) || state.gameTime;
  state.goldTimeline = null;
  state.goldPlayers = null;
  attachRecordedGoldTimeline();
  void fetchGoldTimeline(postGame.gameId);
  for (const side of ['blue', 'red']) for (const key of ['score', 'towers', 'dragons', 'barons']) state[side][key] = postGame[side][key];
  return true;
}
function resetDraftState() {
  // 离开 BP 后必须清掉上一局/演示数据，否则 overlay 会继续显示旧阵容。
  state.draft = { round: '', timer: null, active: 'blue', blueBans: [], redBans: [], bluePicks: [], redPicks: [], blueHover: [], redHover: [], blueBanHover: [], redBanHover: [] };
  // 分路表跟着 BP 清空：新房间必须重新采集 assignedPosition，旧局的分路不能带进下一局。
  state.draftRoles = { blue: [null, null, null, null, null], red: [null, null, null, null, null] };
}
// live 模式在真实数据到达前保持空选手/空比分；上一局的 Live Client 玩家不能带进下一局。
// 目标事件账本跟着新局重置：LCDA events 是滚动窗口，龙/塔计数必须跨轮询增量累计（见 live-data.js）。
let objectiveLedger = createObjectiveLedger();
function resetLiveReadings() {
  econOcrStore.clear();
  pixelBars.clear();
  protocolFeed.clear();
  objectiveLedger = createObjectiveLedger();
  liveClientWatchdog.reset();
  for (const key of ['pixelBars','econOcr','protocolFeed']) {
    state[key] = { active: false, updatedAt: null, stale: false };
  }
  state.protocolDecode = false;
  state.capability = null;
}

function resetLiveGameData() {
  resetLiveReadings();
  frozenSnapshot = null;
  lcdaEventSeen.clear();
  state.gameTime = 0;
  state.postGame = null;
  state.replayResult = null;
  state.mvp = null;
  state.goldTimeline = null;
  state.goldPlayers = null;
  state.timeline = [];
  state.highlights = [];
  state.nextDragonType = state.nextDragonSpawnAt = state.baronBuff = state.elderBuff = null;
  // 经济曲线记录跟着新局清空（写一条 reset 标记方便调试日志分段）。
  econCurveSamples = [];
  econCurveRoster = null;
  appendEconCurveLine({ type: 'reset', at: Date.now() });
  // ban 快照跟着旧局清空；InProgress 分支会先把 BP 快照取走再调这里（见下）。
  state.gameBans = { blue: [], red: [] };
  state.players = [];
  state.goldEstimated = false;
  state.goldSource = 'mock';
  if (state.live && state.live.game) state.live.game = { source: 'live_client', parsed: false, players: 0, gameId: null };
  for (const side of ['blue', 'red']) {
    if (!state[side] || typeof state[side] !== 'object') state[side] = {};
    Object.assign(state[side], { score: 0, gold: null, towers: 0, dragons: 0, barons: 0, heralds: 0, grubs: 0, dragonTypes: [], elder: null });
  }
}
function applyDraftSession(session) {
  const draft = normalizeDraftSession(session, championLabel);
  if (!draft) {
    // session 为空（刚进房间）也要标记为 LCU 来源，parsed=false 只表示暂时没有可展示的 pick/ban。
    resetDraftState();
    state.live.draft = { source: 'lcu', parsed: false, actions: 0, updatedAt: Date.now() };
    return false;
  }
  state.draft.bluePicks = Array.isArray(draft.bluePicks) ? draft.bluePicks : [];
  state.draft.redPicks = Array.isArray(draft.redPicks) ? draft.redPicks : [];
  state.draft.blueBans = Array.isArray(draft.blueBans) ? draft.blueBans : [];
  state.draft.redBans = Array.isArray(draft.redBans) ? draft.redBans : [];
  // BP ban 快照（赛后 ban 位真值源）：.rofl 与 EOG 报文都不含 ban 数据，赛后页只能靠这里
  // 留下的快照渲染真实 ban 位；进对局时由 InProgress 分支固化，之后 draft 被清也不受影响。
  state.gameBans = { blue: state.draft.blueBans.slice(0, 5), red: state.draft.redBans.slice(0, 5) };
  state.draft.blueHover = Array.isArray(draft.blueHover) ? draft.blueHover : [];
  state.draft.redHover = Array.isArray(draft.redHover) ? draft.redHover : [];
  state.draft.blueBanHover = Array.isArray(draft.blueBanHover) ? draft.blueBanHover : [];
  state.draft.redBanHover = Array.isArray(draft.redBanHover) ? draft.redBanHover : [];
  state.draft.timer = draft.timer === null || draft.timer === undefined ? null : draft.timer;
  state.draft.round = draft.phase || '';
  state.draft.active = draft.active || 'blue';
  if (Array.isArray(draft.blueRoles) && Array.isArray(draft.redRoles)) {
    state.draftRoles = { blue: draft.blueRoles.slice(0, 5), red: draft.redRoles.slice(0, 5) };
  }
  state.live.draft = { source: 'lcu', parsed: draft.parsed, actions: draft.actionCount, updatedAt: Date.now() };
  if (draft.parsed) warmSplashPool();
  return draft.parsed;
}
async function pollLcuDraft() {
  const connection = await getLcuConnection();
  if (!connection) {
    state.live.lcu = { ...state.live.lcu, connected: false, phase: null, lastError: state.live.lcu.lastError || '未找到 LCU 连接信息' };
    return;
  }
  if (!connection.password) { state.live.lcu = { connected: false, discovery: connection.source, port: connection.port, phase: null, lastError: '已找到 LCU 端口，但缺少 remoting-auth-token' }; return; }
  try {
    const phase = await fetchLcuJson(connection, '/lol-gameflow/v1/gameflow-phase');
    state.live.lcu = { connected: true, discovery: connection.source || 'environment', phase, lastError: null };
    // InProgress 优先级最高：新一局必须切回局内。只有同一局（gameId 相同且赛后数据刚生成）
    // 的赛后状态才保留，避免 :2999 短暂断流后刚生成的赛后数据被下一轮轮询抹掉。
    if (phase === 'InProgress' && state.mode === 'live' && state.phase !== 'in_game') {
      const postGame = state.postGame;
      const sameGame = postGame && postGame.gameId && state.live.game && state.live.game.gameId &&
        String(postGame.gameId) === String(state.live.game.gameId);
      const recent = postGame && postGame.capturedAt && Date.now() - postGame.capturedAt < 5 * 60 * 1000;
      if (!(sameGame && recent)) {
        // 固化本局 BP 的 ban 快照：只有从 draft 直接进对局才保留（BP 期间 applyDraftSession
        // 实时刷新 gameBans）；跳过 BP 的观战/中途加入不得残留上一局的快照。
        // 必须在 resetLiveGameData() 清场之前取走，否则快照跟着旧局数据一起被清掉。
        const banSnapshot = state.phase === 'draft' ? state.gameBans : null;
        state.phase = 'in_game';
        state.postGame = null;
        state.goldTimeline = null;
        state.goldPlayers = null;
        frozenSnapshot = null;
        resetLiveGameData();
        if (banSnapshot) state.gameBans = banSnapshot;
        liveClientWatchdog.reset();
      }
    }
    // 结算窗口很短：PreEndOfGame / EndOfGame 期间 eog-stats-block 才可读，错过就只能用局内快照。
    if (state.mode === 'live' && (phase === 'PreEndOfGame' || phase === 'EndOfGame' || phase === 'WaitForStatsScreen')) {
      state.phase = 'post_game';
      if (!state.postGame) {
        let eog = null;
        try { eog = await fetchLcuJson(connection, '/lol-end-of-game/v1/eog-stats-block'); } catch (error) { eog = null; }
        let postGame = null;
        try { postGame = buildPostGame({ eog, frozen: frozenSnapshot, championLabel }); } catch { postGame = null; }
        if (postGame) {
          state.postGame = { ...postGame, capturedAt: Date.now() };
          state.players = postGame.players;
          state.gameTime = Math.floor(postGame.gameLength) || state.gameTime;
          for (const side of ['blue', 'red']) {
            for (const key of ['score', 'towers', 'dragons', 'barons']) state[side][key] = postGame[side][key];
          }
          state.goldTimeline = null;
          state.goldPlayers = null;
          attachRecordedGoldTimeline();
          void fetchGoldTimeline(postGame.gameId);
        }
      }
    }
    if (phase === 'ChampSelect' && state.mode === 'live') {
      // 进入 BP 就是实战：即使 session 还是空的（刚进房间），阶段也必须切到 draft。
      state.phase = 'draft';
      state.postGame = null;
      frozenSnapshot = null;
      state.highlights = [];
      resetLiveGameData();
      liveClientWatchdog.reset();
      try {
        const session = await fetchLcuJson(connection, '/lol-champ-select/v1/session');
        applyDraftSession(session);
      } catch (e) {
        // 客户端刚进房间或 session 短暂 404：不要保留上一局的 BP。
        resetDraftState();
        state.live.draft = { source: 'lcu', parsed: false, actions: 0, error: e.message, updatedAt: Date.now() };
      }
    } else if (state.mode === 'live' && state.phase === 'draft') {
      // 离开 ChampSelect（Lobby/Matchmaking/None）：退出 BP，清空旧阵容。
      // 模拟模式必须挡在外面：剧本每秒把 phase 写回 draft，这里若照样清空，页面会以 1Hz 在
      // 「有 BP 数据」和「空 BP」之间跳（控台整页上下弹、OBS ban 栏头像闪）。
      state.phase = 'lobby';
      resetDraftState();
      state.live.draft = { source: 'lcu', parsed: false, actions: 0, phase, updatedAt: Date.now() };
    }
  } catch (e) {
    state.live.lcu = { connected: false, discovery: connection.source, phase: null, lastError: e.message };
    lcuConnections.invalidate();
  }
}
setInterval(() => pollLcuDraft().then(() => broadcast()).catch(() => {}), 1200);

// Live Client Data：只在真实对局中可用（127.0.0.1:2999），无对局时静默失败。
let liveClientStats = { connected: false, lastSuccess: 0, lastError: null };
// 原始事件诊断落盘：LCDA events 是滚动窗口，增量账本只管计数，这里把窗口里出现过的每条事件
// 按身份键去重后原样追加到 .tmp/lcda-events.jsonl，用于核实 OBJECTIVE_EVENTS 的事件名
// （潮虫 HordeKill 等映射从未在真机上验证过）。写失败不影响主链路。
const lcdaEventSeen = new Set();
function logLcdaEvents(payload) {
  try {
    const events = payload && payload.events && Array.isArray(payload.events.Events) ? payload.events.Events : [];
    if (!events.length) return;
    const gt = Math.floor(Number(payload.gameData && payload.gameData.gameTime) || -1);
    for (const ev of events) {
      // EventID 必须进键：同局同玩家连杀 3 只潮虫的 3 条 HordeKill 其余字段完全一样（真机实测 2026-11-18）。
      const key = JSON.stringify([ev.EventID, ev.EventName, ev.KillerName, ev.VictimName, ev.TurretKilled, ev.DragonType, ev.AssistingUnitNames, ev.MultiKillLength]);
      if (lcdaEventSeen.has(key)) continue;
      lcdaEventSeen.add(key);
      const logPath = path.join(__dirname, '..', '.tmp', 'lcda-events.jsonl');
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, JSON.stringify({ t: gt, ev }) + '\n');
    }
  } catch (e) { /* 诊断日志不影响数据链路 */ }
}
async function pollLiveClient() {
  try {
    const payload = await requestJson(LIVE_CLIENT_URL + '/liveclientdata/allgamedata', { timeout: 1200 });
    const time = payload?.gameData?.gameTime;
    const incomingId = payload?.gameData?.gameId || payload?.gameId;
    const locked = state.phase === 'post_game' && state.postGame;
    const previousId = locked ? locked.gameId : frozenSnapshot?.gameId;
    const changed = previousId && incomingId && String(previousId) !== String(incomingId);
    if (Array.isArray(payload?.allPlayers) && payload.allPlayers.length) {
      if (changed || (locked && Number.isFinite(time) && time + 60 < locked.gameLength)) {
        resetLiveGameData();
        resetDraftState();
      } else if (!locked && Number.isFinite(time) && time + 0.5 < frozenSnapshot?.gameTime) {
        resetLiveReadings();
        econCurveSamples = econCurveSamples.filter(sample => sample.t <= time);
      }
    }
    logLcdaEvents(payload);
    const currentPayload = { ...payload, events: { Events: readEvents(payload) } };
    // 像素读条与 Live Client Data 是两个独立数据源：这里把「这一轮还有效的 bar」一起交给归一化，
    // 由它按 (team, 行序) 回填 hpPercent/resourcePercent；过期读数在 store 里就已经被过滤掉。
    const live = normalizeLiveState(payload, {
      pixelBars: pixelBars.snapshot(),
      econOcr: econOcrStore.snapshot(),
      protocol: protocolResolver(),
      objectiveLedger,
      // 本轮 LCDA 请求已经成功：这是实测到的 liveClient 可达信号，不是为了对齐 capability.mode 而伪造。
      // 其余信号只在 state 真的记录时才传；没有 LCU 连接时 gameflowPhase 为 null，由 data-capability 的显式 mode 说明兜底。
      capabilitySources: {
        liveClient: true,
        gameflowPhase: state.live && state.live.lcu ? state.live.lcu.phase : null,
        observerServerIp: state.live && state.live.observerServerIp ? state.live.observerServerIp : null,
        isPlayingReplay: state.replay && state.replay.isPlayingReplay === true,
        timelineAvailable: state.timelineAvailable === true
      }
    });
    if (!live) throw new Error('实时对局数据为空');
    state.timeline = latestTimeline(buildTimeline(currentPayload), 50);
    state.highlights = latestHighlights(buildHighlights(currentPayload), MAX_HIGHLIGHTS);
    liveClientWatchdog.success(live.gameTime);
    // New-game detection must happen before normalization, while the old caches can still be discarded.
    if (!(state.phase === 'post_game' && state.postGame)) {
      state.mode = 'live';
      state.phase = 'in_game';
      state.gameTime = Math.floor(live.gameTime);
      // LCDA 局内 position 恒 NONE：用 BP 阶段采集的 assignedPosition（cellId 顺序=参赛者顺序）
      // 按蓝红各自行序回填 player.position，HUD 才能按 上野中下辅 排序。没有分路数据的选手保持原样。
      const draftRoles = state.draftRoles || { blue: [], red: [] };
      const seen = { blue: 0, red: 0 };
      state.players = live.players.map(player => {
        if (!player) return player;
        const side = player.team === 'red' ? 'red' : 'blue';
        const role = (draftRoles[side] || [])[seen[side]] || null;
        seen[side] += 1;
        return role ? { ...player, position: role } : player;
      });
      for (const side of ['blue', 'red']) {
        for (const key of ['score', 'towers', 'dragons', 'barons', 'heralds', 'grubs', 'dragonTypes']) state[side][key] = live[side][key];
        // 队伍金币 = 逐人 totalGold 相加（econ-ocr OCR 真值 / 协议流解码值）；
        // 任一人缺读数就整队报 null（HUD 画 —），绝不回退到估算口径。
        const roster = state.players.filter(player => player && player.team === side);
        state[side].gold = roster.length && roster.every(player => player.totalGold !== null && player.totalGold !== undefined)
          ? roster.reduce((total, player) => total + Number(player.totalGold), 0)
          : null;
      }
      // 转播注记（非 LCU 标准，假 LCDA/转播台注入）：下一只元素龙类型与大龙 buff 状态；真实数据缺省 null。
      state.nextDragonType = live.nextDragonType || null;
  state.nextDragonSpawnAt = live.nextDragonSpawnAt != null ? live.nextDragonSpawnAt : null;
      state.baronBuff = live.baronBuff || null;
state.elderBuff = live.elderBuff || null;
      // 队伍金币已是逐人真值相加（不再有估算口径）；任一人缺读数时上面已置 null。
      state.goldEstimated = false;
      state.goldSource = 'sum-of-players';
      // 协议流解码器未接入时是 false：此时玩家只有 LCDA 的估算字段，不能当成精确值展示。
      state.protocolDecode = live.protocolDecode === true;
      // 数据可用性矩阵随每帧下发：HUD 按它决定画不画、按什么精度标（t20）。
      state.capability = live.capability || null;
      state.pixelBars = live.pixelBars || { active: false, updatedAt: null, stale: false };
      const protocolSnapshot = protocolFeed.snapshot();
      state.protocolFeed = { active: protocolSnapshot.active === true, updatedAt: protocolSnapshot.updatedAt, stale: protocolSnapshot.stale === true };
      frozenSnapshot = {
        gameId: live.gameId || null,
        gameTime: Math.floor(live.gameTime),
        gameMode: live.gameMode,
        players: live.players.map(player => ({ ...player })),
        blue: { score: live.blue.score, towers: live.blue.towers, dragons: live.blue.dragons, barons: live.blue.barons },
        red: { score: live.red.score, towers: live.red.towers, dragons: live.red.dragons, barons: live.red.barons }
      };
    }
    liveClientStats = { connected: true, lastSuccess: Date.now(), lastError: null };
    state.live.game = { source: 'live_client', parsed: true, players: live.players.length, events: live.eventCount, gameId: live.gameId || null, updatedAt: Date.now() };
  } catch (error) {
    const lost = liveClientStats.connected;
    liveClientStats = { ...liveClientStats, connected: false, lastError: error.message };
    state.live.game = { source: 'live_client', parsed: false, connected: false, error: error.message, updatedAt: Date.now() };
    if (lost && Date.now() - liveClientStats.lastSuccess > 10000) state.live.game.stale = true;
    if (state.phase === 'in_game' && liveClientWatchdog.failure(state.gameTime)) {
      if (enterPostGameFromFrozen()) state.live.game = { ...state.live.game, fallback: 'frozen', updatedAt: Date.now() };
    }
  }
}
setInterval(pollLiveClient, 1000);

// 全局 A 键钩子（uiohook-napi，被动监听不消费按键）：in_game 阶段按 A 翻转 HUD 显隐——LoL 客户端与软件同时收到 A 键。
try {
  const { uIOhook, UiohookKey } = require('uiohook-napi');
  uIOhook.on('keydown', event => {
    if (event && event.keycode === UiohookKey.A && state.phase === 'in_game') {
      if (state.broadcastConfig && state.broadcastConfig.hudKeyHook === false) return; // 控台开关禁用
      state.hudHidden = !state.hudHidden;
      broadcast();
    }
  });
  uIOhook.start();
} catch (error) {
  console.warn('[hud-key] 全局 A 键钩子不可用：' + error.message);
}

// 阶段切换时按映射自动切 OBS 场景；同一阶段只触发一次，避免每帧重复请求。
let lastAutoPhase = null;
function applyAutoScene() {
  const scene = state.autoSwitch && state.autoSwitch[state.phase];
  if (!scene || !obs.status.connected || lastAutoPhase === state.phase) return;
  lastAutoPhase = state.phase;
  obs.setScene(scene).catch(() => {});
}
// MVP 时刻不是 phase（走不了 applyAutoScene 的 phase 门控）：/api/mvp 发送后切到
// autoSwitch.mvp 场景，清除后切回 post_game 场景。OBS 未连接或未配置时静默跳过。
function switchMvpScene(sent) {
  if (!obs.status.connected) return;
  const mapping = state.autoSwitch || {};
  const target = sent ? mapping.mvp : mapping.post_game;
  if (!target) return;
  obs.setScene(target).then(snapshot => { state.obs = snapshot; broadcast(); }).catch(() => {});
}
function cloneState() { return JSON.parse(JSON.stringify(state)); }
function runDirector() {
  const triggers = directorEngine.evaluate(state);
  for (const trigger of triggers) {
    try { applyBroadcastCue(trigger.cue, trigger.payload); } catch {}
  }
  state.director = directorEngine.snapshot();
  return triggers.length;
}
function broadcast() {
  applyAutoScene();
  runDirector();
  state.obs = obs.snapshot();
  state.updatedAt = Date.now();
  let payload;
  try {
    payload = `data: ${JSON.stringify(cloneState())}\n\n`;
  } catch {
    return;
  }
  for (const res of clients) {
    try {
      if (res.writableEnded || res.destroyed) {
        clients.delete(res);
        continue;
      }
      res.write(payload);
    } catch {
      // 单个 SSE 客户端断开不能影响其他观众。
      clients.delete(res);
      try { res.end(); } catch {}
    }
  }
}
// 保存布局后立刻推给所有打开的 HUD / 编辑页：OBS 的 browser source 不会自己重载，
// 靠这条 SSE 事件让新布局当场生效，不用右键「刷新缓存」。
function broadcastLayout(layout) {
  let items = {};
  try { items = (layout && layout.items) || {}; } catch { items = {}; }
  const payload = 'event: hud-layout\ndata: ' + JSON.stringify(items) + '\n\n';
  console.log('[hud-layout] push ' + Object.keys(items).length + ' item(s) -> ' + clients.size + ' client(s)');
  for (const res of clients) {
    try {
      if (res.writableEnded || res.destroyed) { clients.delete(res); continue; }
      res.write(payload);
    } catch {
      clients.delete(res);
      try { res.end(); } catch {}
    }
  }
}
// 像素读条过期保护：读数超过 2000ms 没更新就必须把生命/资源条降回 unavailable 并把玩家字段清成 null，
// 绝不保留上一轮百分比冒充当前血量。每秒执行一次，即使 Live Client Data 断流也照样生效。
function refreshPixelBars() {
  const snapshot = pixelBars.snapshot();
  const active = snapshot.active === true;
  state.pixelBars = { active, updatedAt: snapshot.updatedAt, stale: snapshot.stale === true };
  if (active) return;
  state.capability = applyPixelBarsAvailability(state.capability, false);
  for (const player of Array.isArray(state.players) ? state.players : []) {
    if (!player || typeof player !== 'object') continue;
    player.hpPercent = null;
    player.resourcePercent = null;
    player.shieldPercent = null;
    player.resourceColor = null;
    player.pixelBars = null;
  }
}

// 像素读数可能 10Hz 上报，但 HUD 只按 1Hz 重绘就够；这里限流，避免每帧都跑一遍导播与全量序列化。
let lastPixelBroadcastAt = 0;
function onPixelBarsUpdate(snapshot) {
  state.pixelBars = { active: snapshot.active === true, updatedAt: snapshot.updatedAt, stale: snapshot.stale === true };
  state.capability = applyPixelBarsAvailability(state.capability, snapshot.active === true);
  // 只在实盘把读数写进玩家；mock 演示模式不许把真实读数混进演示数据。
  if (state.mode === 'live') applyBarsToPlayers(state.players, snapshot.bars);
  const now = Date.now();
  if (now - lastPixelBroadcastAt < 250) return;
  lastPixelBroadcastAt = now;
  broadcast();
}

// 屏幕经济面板 OCR 失效保护：解析超过 2000ms 没更新就必须把 totalGold 降回 unavailable，
// 并清掉 econ 标记与（econ 来源的）玩家金币，绝不让上一帧的金币冒充当前值。
function refreshEconOcr() {
  const snapshot = econOcrStore.snapshot();
  const active = snapshot.active === true;
  state.econOcr = { active, updatedAt: snapshot.updatedAt, stale: snapshot.stale === true };
  if (state.mode === 'live' && state.phase === 'in_game') {
    applyEconOcrToPlayers(state.players, snapshot.rows, snapshot.csRows);
  }
  if (active) return;
  state.capability = applyEconOcrAvailability(state.capability, false);
  for (const player of Array.isArray(state.players) ? state.players : []) {
    if (!player || typeof player !== 'object') continue;
    if (player.econGold === null || player.econGold === undefined) continue;
    player.econGold = null;
    player.totalGold = null;
    player.totalGoldPrecision = null;
  }
}

// OCR 解析约 1Hz 上报，HUD 按 1Hz 重绘就够；限流避免每包都跑导播与全量序列化。
let lastEconBroadcastAt = 0;
function recordEconCurveSample() {
  if (state.mode !== 'live' || state.phase !== 'in_game') return;
  const players = Array.isArray(state.players) ? state.players : [];
  if (players.length !== 10) return;
  const t = Math.floor(Number(state.gameTime));
  if (!Number.isFinite(t) || t < 0) return;
  if (!econCurveRoster) {
    econCurveRoster = players.map(p => ({
      team: p && p.team === 'red' ? 'red' : 'blue',
      champion: (p && p.champion) || '',
      name: (p && p.name) || ''
    }));
    appendEconCurveLine({ type: 'roster', at: Date.now(), players: econCurveRoster });
  }
  const g = players.map(p => {
    // 注意 Number(null)===0：没读数（null）必须记 null（沿用上一帧），不能记成 0 金币。
    if (!p || p.totalGold === null || p.totalGold === undefined) return null;
    const gold = Number(p.totalGold);
    return Number.isFinite(gold) && gold >= 0 ? Math.round(gold) : null;
  });
  if (!g.some(v => v !== null)) return;
  econCurveSamples.push({ t, g });
  appendEconCurveLine({ type: 'sample', t, g, at: Date.now() });
}

function onEconOcrUpdate(snapshot) {
  state.econOcr = { active: snapshot.active === true, updatedAt: snapshot.updatedAt, stale: snapshot.stale === true };
  state.capability = applyEconOcrAvailability(state.capability, snapshot.active === true);
  // 只在实盘把真值写进玩家；mock 演示模式不许把真实读数混进演示数据。
  if (state.mode === 'live' && state.phase === 'in_game') applyEconOcrToPlayers(state.players, snapshot.rows, snapshot.csRows);
  if (snapshot.active) recordEconCurveSample();
  const now = Date.now();
  if (now - lastEconBroadcastAt < 250) return;
  lastEconBroadcastAt = now;
  broadcast();
}

// 协议流失效保护：超过 2000ms 没有新包就必须把精确字段清回 null 并把契约降回 unavailable。
// 关键帧值是真的，但过了时效就只是「上一包的数字」，继续展示等于伪造当前值。
function refreshProtocolFeed() {
  const snapshot = protocolFeed.snapshot();
  const active = snapshot.active === true;
  state.protocolFeed = { active, updatedAt: snapshot.updatedAt, stale: snapshot.stale === true };
  if (active) return;
  state.capability = applyProtocolAvailability(state.capability, false);
  state.protocolDecode = false;
  for (const player of Array.isArray(state.players) ? state.players : []) {
    if (!player || typeof player !== 'object') continue;
    player.csExact = null;
    // econ-ocr 保持期内（econGold 非空）totalGold 归 OCR 所有：协议流失效不许把它清掉，
    // 否则 HUD 每秒在「真值→—」之间闪一次。字段归属与 capability 层 applyProtocolAvailability 同构。
    if (player.econGold !== null && player.econGold !== undefined) {
      player.xp = null;
      player.csAsOf = null;
      player.xpAsOf = null;
      continue;
    }
    player.totalGold = null;
    player.xp = null;
    player.csAsOf = null;
    player.xpAsOf = null;
    // KDA 的数值本身是精确的（LCDA 也给），来源切换交给下一次轮询统一处理，
    // 避免「数值还是协议流的、来源标记已经改成 LCDA」的短暂错位。
  }
}

// 把当前有效的协议流包变成 normalizePlayer 的 protocol 查询函数；
// 没有有效包时返回 null，归一化就会退回 Live Client Data，并在 capability 里标 unavailable。
function protocolResolver() {
  const snapshot = protocolFeed.snapshot();
  if (snapshot.active !== true || !Array.isArray(snapshot.players) || !snapshot.players.length) return null;
  // 逐字段精确性由每条记录自己的 precision 判定（presence 只用于上层 capability 升级）。
  const byChampion = new Map();
  const byRow = new Map();
  const rows = { blue: 0, red: 0 };
  for (const record of snapshot.players) {
    if (!record || typeof record !== 'object') continue;
    if (record.championName) byChampion.set(String(record.championName).toLowerCase(), record);
    const side = record.team === 'blue' || record.team === 'red' ? record.team : null;
    if (!side) continue;
    byRow.set(side + ':' + rows[side], record);
    rows[side] += 1;
  }
  const cursor = { blue: 0, red: 0 };
  const claimed = new Set();
  return function resolve(player) {
    if (!player || typeof player !== 'object') return null;
    const champion = String(player.championName || player.champion || '').toLowerCase();
    let record = champion ? byChampion.get(champion) : null;
    if (record) claimed.add(record);
    if (!record) {
      const side = player.team === 'BLUE' || player.team === 'ORDER' ? 'blue'
        : player.team === 'RED' || player.team === 'CHAOS' ? 'red' : null;
      if (!side) return null;
      // 行序兜底必须跳过已被认领（英雄名匹配命中）的记录，否则两个人会领到同一份 cs/gold。
      while (cursor[side] < snapshot.players.length) {
        const candidate = byRow.get(side + ':' + cursor[side]) || null;
        cursor[side] += 1;
        if (candidate && !claimed.has(candidate)) { record = candidate; break; }
      }
      if (record) claimed.add(record);
    }
    if (!record) return null;
    // 只把本条记录真的解出的 exact 字段交给 normalizePlayer：这里不能放 null。
    // live-data 的 protocolFields 用 Number(value) 取值，Number(null) === 0 会把缺席字段
    // 伪造成 0 精确值（t39 实测：只发 xp 的包曾把全队 csExact/totalGold 变 0，KDA 变 0/0/0）。
    // 缺席字段直接不返回键，protocolFields 取到 undefined 才会回落 null。
    const picked = {};
    // cs/KDA 只认 exact；gold/xp 额外接受 quantized（残差 IEEE 字节解出的关键帧值，亚单位漂移），
    // 精度一起带给 live-data → capability，页面才知道该标「解码值 ±1」而不是「精确」。
    for (const key of ['cs', 'kills', 'deaths', 'assists']) {
      if (isExactField(record, key)) picked[key] = record[key];
    }
    for (const key of ['totalGold', 'xp']) {
      if (!isDecodedField(record, key)) continue;
      picked[key] = record[key];
      picked.precision = picked.precision || {};
      picked.precision[key] = decodedPrecision(record, key);
    }
    // asOf 只在真有精确字段时才有意义；缺席同理不能传 null（Number(null) === 0）。
    if (Object.keys(picked).length && record.asOf !== null && record.asOf !== undefined) picked.asOf = record.asOf;
    return picked;
  };
}

// 协议流包可能 10Hz 上报，HUD 只按 1Hz 重绘；限流避免每包都跑全量序列化与导播评估。
let lastProtocolBroadcastAt = 0;
function onProtocolFeedUpdate(snapshot) {
  const active = snapshot.active === true;
  state.protocolFeed = { active, updatedAt: snapshot.updatedAt, stale: snapshot.stale === true };
  const presence = protocolPresence(snapshot.players);
  const protocolKda = active && Array.isArray(snapshot.players)
    && snapshot.players.some(record => isExactField(record, 'kills') && isExactField(record, 'deaths') && isExactField(record, 'assists'));
  state.capability = applyProtocolAvailability(state.capability, active, {
    cs: presence.cs,
    // gold/xp 传精度档（'exact' / 'quantized'）：quantized 时页面标量化值，不能冒充精确值。
    gold: presence.goldPrecision || presence.gold,
    xp: presence.xpPrecision || presence.xp,
    kda: protocolKda
  });
  state.protocolDecode = active && Array.isArray(snapshot.players) && snapshot.players.length > 0;
  // 只在实盘写玩家；mock 演示数据不许被真实协议流污染。
  if (state.mode === 'live' && active) applyProtocolToPlayers(state.players, snapshot.players);
  const now = Date.now();
  if (now - lastProtocolBroadcastAt < 250) return;
  lastProtocolBroadcastAt = now;
  broadcast();
}

// ---- 演示剧本（mock 模式）---------------------------------------------------
// 一场比赛压缩成 ~3 分钟循环：等待开始 → BP → 赛中 → 赛后（含 MVP 评选），
// 剧本内容本身是纯函数（src/mock-demo.js），这里只把快照写进 state 并推进系列赛。
function demoConfig() {
  return readMockConfig() || state.broadcastConfig || {};
}
function demoTournamentName() {
  const cfg = demoConfig();
  return (cfg.series && cfg.series.name) || cfg.tournamentName || '';
}
function demoTeams() {
  const script = mockDemo.script();
  return { blue: { name: script.teams.blue.name }, red: { name: script.teams.red.name } };
}
// 用模拟专用配置重建剧本：队名/简称/队标、十名选手、BO 全部来自 data/mock/broadcast.json。
function applyMockScript() {
  const cfg = readMockConfig() || {};
  return mockDemo.setInput({
    teams: {
      blue: cfg.teams && cfg.teams.blue,
      red: cfg.teams && cfg.teams.red
    },
    players: Array.isArray(cfg.players) ? cfg.players : []
  });
}
// 演示里手动点过「结束这轮比赛」后不要再自动开新一场，否则几秒后又会冒出「第 1 局 0:0」，
// 用户看起来像「结束按钮没用」。重播 / 进模拟 / 开新一轮都会把它放开。
let demoSeriesHeld = false;
function demoSeriesStart() {
  demoSeriesHeld = false;
  const store = mockSeriesStore;
  try {
    const cfg = readMockConfig() || {};
    const bestOf = (cfg.series && cfg.series.bestOf) || 3;
    state.series = store.snapshot(store.start({ tournament: demoTournamentName(), bestOf, teams: demoTeams() }));
  } catch (error) {
    state.series = store.snapshot();
  }
}
function demoSeriesAdvance() {
  // 演示里每次循环 = 一局：比分够就收尾开新一轮，否则进下一局。
  const store = mockSeriesStore;
  if (demoSeriesHeld) { state.series = store.snapshot(); return; }
  try {
    const series = store.read();
    const snap = store.snapshot(series);
    // 局数在记录那一局时已经推进过；这里只在比分打满（或已收尾）时换一场新的演示比赛。
    if (series.status === 'running' && !snap.decided) {
      state.series = snap;
      return;
    }
    if (series.status === 'running' || series.status === 'finished') store.end();
    demoSeriesStart();
  } catch (error) {
    state.series = store.snapshot();
    demoSeriesStart();
  }
}
function demoRecordGame(scene) {
  if (!scene || !scene.result) return;
  const store = mockSeriesStore;
  try {
    const mvp = state.mvp && state.mvp.name ? { name: state.mvp.name, team: state.mvp.team } : null;
    let series = store.recordGame({
      winner: scene.result.winner,
      blueKills: scene.result.blueKills,
      redKills: scene.result.redKills,
      duration: scene.result.duration,
      mvp
    });
    // 记完立刻进下一局：赛后页显示的「第 N 局」必须是下一局，别让 1:0 挂在本局头上。
    if (store.snapshot(series).status === 'running' && !store.snapshot(series).decided) {
      series = store.nextGame();
    }
    state.series = store.snapshot(series);
  } catch (error) {
    state.series = store.snapshot();
  }
}
function applyDemoScene(scene, previousStage) {
  const teams = demoTeams();
  state.phase = scene.phase;
  state.gameTime = scene.gameTime;
  for (const side of ['blue', 'red']) {
    state[side] = { ...(state[side] || {}), ...scene[side], name: teams[side].name || scene[side].name };
  }
  state.draft = scene.draft;
  state.players = scene.players;
  state.postGame = scene.postGame;
  state.demo.stage = scene.stage;
  state.demo.progress = Math.round(scene.progress * 1000) / 1000;
  // 只在刚进入赛后那一帧记这一局：同一次循环里反复渲染 post 不能重复计分。
  if (scene.stage === 'post' && previousStage !== 'post') demoRecordGame(scene);
}

// 进入模拟模式：读模拟专用配置 → 重建剧本 → 归零模拟系列赛 → 从等待开始演。
// 真实系列赛与真实配置全程只读不写。
function startMockSession() {
  resetLiveGameData();
  state.mode = 'mock';
  applyMockScript();
  state.demo = { playing: true, speed: (state.demo && state.demo.speed) || 1, elapsed: 0, stage: 'lobby', progress: 0 };
  try { mockSeriesStore.reset(); } catch (error) { /* 内存 store 重置失败不影响开演 */ }
  demoSeriesStart();
  state.goldEstimated = false;
  state.goldSource = 'mock';
  applyDemoScene(mockDemo.sceneAt(0), null);
  saveConfig();
  broadcast();
  return state;
}

// 退出模拟模式：模拟系列赛与剧本身份整块丢掉，回到真实数据（真实比分从 data/series.json 重新读）。
function exitMockSession() {
  state.mode = 'live';
  try { mockSeriesStore.reset(); } catch (error) { /* 忽略：退出时清不掉也不该挡住回真实 */ }
  demoSeriesHeld = false;
  mockDemo.setInput(null);
  state.demo = { playing: false, speed: 1, elapsed: 0, stage: 'lobby', progress: 0 };
  state.series = seriesStore.snapshot();
  // 退出模拟不能把演示的时间/阶段/BP 留在真实模式里（否则首页显示「赛后 21:00」而比分 0:0）。
  state.phase = 'draft';
  state.gameTime = 0;
  state.draft = { round: '', timer: null, active: 'blue', bluePicks: [], redPicks: [], blueBans: [], redBans: [], blueHover: [], redHover: [] };
  state.postGame = null;
  frozenSnapshot = null;
  state.mvp = null;
  resetLiveGameData();
  saveConfig();
  broadcast();
  return state;
}

function tick() {
  refreshPixelBars();
  refreshProtocolFeed();
  refreshEconOcr();
  if (state.mode === 'mock') {
    state.goldEstimated = false;
    state.goldSource = 'mock';
    const before = state.demo.stage;
    if (state.demo.playing) {
      state.demo.elapsed += 1000 * state.demo.speed;
      while (state.demo.elapsed >= mockDemo.LOOP_MS) {
        state.demo.elapsed -= mockDemo.LOOP_MS;
        demoSeriesAdvance();
      }
    }
    applyDemoScene(mockDemo.sceneAt(state.demo.elapsed), before);
  }
  broadcast();
}
setInterval(tick, 1000);

const MAX_BODY_BYTES = 1024 * 1024;
function readBody(req, res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const fail = error => {
      if (done) return;
      done = true;
      if (res && !res.headersSent) json(res, 413, { ok: false, error: 'payload_too_large' });
      reject(error);
    };
    const declared = Number(req.headers && req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      return fail(Object.assign(new Error('payload_too_large'), { statusCode: 413, code: 'payload_too_large' }));
    }
    req.on('data', chunk => {
      if (done) return;
      size += Buffer.byteLength(chunk);
      if (size > MAX_BODY_BYTES) return fail(Object.assign(new Error('payload_too_large'), { statusCode: 413, code: 'payload_too_large' }));
      // 收 Buffer 而不是拼接字符串：多字节字符（中文）跨 chunk 边界时字符串拼接会损坏。
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      // 先解析、后落定：done 先置 true 会把错误响应挡成 no-op，连接挂死。
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
      catch {
        done = true;
        if (res && !res.headersSent) json(res, 400, { ok: false, error: 'invalid_json' });
        reject(Object.assign(new Error('invalid_json'), { statusCode: 400, code: 'invalid_json' }));
        return;
      }
      done = true;
      resolve(body);
    });
    req.on('error', error => { if (!done) { done = true; reject(error); } });
  });
}
function json(res, code, body) {
  if (res.headersSent) return;
  // 不开 CORS：API 只被同源页面/本机工具访问；开放 * 会让任意网页跨域读写本地导播 API。
  res.writeHead(code, {'Content-Type':'application/json; charset=utf-8'});
  res.end(JSON.stringify(body));
}
function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}
function normalizeSceneName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 128) throw badRequest('invalid_scene_name');
  return name;
}
function normalizeAutoSwitch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('invalid_auto_switch');
  const result = {};
  for (const key of ['draft', 'in_game', 'post_game', 'mvp']) {
    const value = body[key];
    if (value === undefined || value === null) { result[key] = ''; continue; }
    if (typeof value !== 'string' || value.trim().length > 128) throw badRequest('invalid_auto_switch');
    result[key] = value.trim();
  }
  return result;
}
function normalizePhase(value) {
  const phase = typeof value === 'string' ? value.trim() : '';
  if (!['draft', 'in_game', 'post_game'].includes(phase)) throw badRequest('invalid_phase');
  return phase;
}
function normalizeTournamentName(value) {
  if (typeof value !== 'string' || value.trim().length > 80) throw badRequest('invalid_tournament_name');
  return value.trim();
}
function addSseClient(res) {
  while (clients.size >= MAX_SSE_CLIENTS) {
    const oldest = clients.values().next().value;
    if (!oldest) break;
    clients.delete(oldest);
    try { oldest.end(); } catch {}
  }
  clients.add(res);
  if (typeof res.on === 'function') {
    res.on('error', () => { clients.delete(res); });
    res.on('close', () => { clients.delete(res); });
  }
}
function serveStyles(res) {
  const file = path.join(publicDir, 'styles.css');
  try { fs.statSync(file); } catch { return json(res, 404, { error: 'not_found' }); }
  res.writeHead(200, {'Content-Type': 'text/css; charset=utf-8'});
  const stream = fs.createReadStream(file);
  stream.on('error', error => { if (!res.headersSent) json(res, 500, { error: error.message }); else res.destroy(); });
  stream.pipe(res);
}
// 静态资源：/assets/* 只映射 public/assets 下的常规文件（本地英雄头像等），防目录穿越。
const ASSET_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8' };
function serveAsset(res, rel) {
  let safe;
  try { safe = path.normalize(decodeURIComponent(rel)); } catch { return json(res, 404, { error: 'not_found' }); }
  if (safe.startsWith('..') || path.isAbsolute(safe)) return json(res, 404, { error: 'not_found' });
  const root = path.join(publicDir, 'assets');
  const file = path.join(root, safe);
  if (!file.startsWith(root)) return json(res, 404, { error: 'not_found' });
  let stat;
  try { stat = fs.statSync(file); } catch { return json(res, 404, { error: 'not_found' }); }
  if (!stat.isFile()) return json(res, 404, { error: 'not_found' });
  const headers = { 'Content-Type': ASSET_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'public, max-age=86400' };
  // SVG 可能内嵌脚本：直接导航打开时禁掉脚本与外部资源；<img> 引用本就不执行脚本。
  if (String(headers['Content-Type']).indexOf('image/svg') === 0) headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'";
  res.writeHead(200, headers);
  const stream = fs.createReadStream(file);
  stream.on('error', error => { if (!res.headersSent) json(res, 500, { error: error.message }); else res.destroy(); });
  stream.pipe(res);
}
// BP/MVP 原画本地缓存：/api/splash/<id>[.jpg]。communitydragon 居中原画按英雄 id 落盘到
// public/assets/splashes/<id>.jpg：命中直接本地流式返回（长 immutable 缓存）；未命中
// 302 到 CDN 让页面立即拿图，同时后台原子下载落盘（tmp+rename，JPEG 魔数校验），
// 下次起全走本地——BP hover/锁定不再冷等外网。
const SPLASH_DIR = path.join(publicDir, 'assets', 'splashes');
const SPLASH_INFLIGHT = new Set();
// 下载队列：全量预热一次要拉 ~170 张，并发限 4 防挤占直播机带宽；
// on-demand（hover 命中未缓存 id）走 urgent 车道插队。
const SPLASH_QUEUE = [];
let splashActive = 0;
const SPLASH_CONCURRENCY = 4;
function drainSplashQueue() {
  while (splashActive < SPLASH_CONCURRENCY && SPLASH_QUEUE.length) {
    const job = SPLASH_QUEUE.shift();
    if (SPLASH_INFLIGHT.has(job.id)) continue;
    splashActive += 1;
    downloadSplash(job.id, job.file, () => { splashActive -= 1; drainSplashQueue(); });
  }
}
function queueSplashDownload(id, file, urgent) {
  const job = { id, file };
  if (urgent) SPLASH_QUEUE.unshift(job); else SPLASH_QUEUE.push(job);
  drainSplashQueue();
}
function downloadSplash(id, file, done) {
  if (SPLASH_INFLIGHT.has(id)) { if (done) done(); return; }
  SPLASH_INFLIGHT.add(id);
  const finish = () => { SPLASH_INFLIGHT.delete(id); if (done) done(); };
  const request = https.get('https://cdn.communitydragon.org/latest/champion/' + id + '/splash-art/centered', response => {
    if (response.statusCode !== 200) { response.resume(); finish(); return; }
    const chunks = [];
    response.on('data', chunk => chunks.push(chunk));
    response.on('end', () => {
      const buf = Buffer.concat(chunks);
      if (buf.length < 4096 || buf[0] !== 0xff || buf[1] !== 0xd8) { finish(); return; }
      const tmp = file + '.tmp';
      try {
        fs.mkdirSync(SPLASH_DIR, { recursive: true });
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, file);
      } catch { try { fs.unlinkSync(tmp); } catch {} }
      finish();
    });
    response.on('error', finish);
  });
  request.on('error', finish);
  request.setTimeout(15000, () => request.destroy(new Error('splash_download_timeout')));
}
// 全量预热：BP 阶段开始（或 BP 页被打开）时把全部英雄原画拉齐落盘，
// 之后任何 hover/锁定都是本地图。每进程只触发一次，已缓存的跳过。
let splashWarmupStarted = false;
function warmSplashPool() {
  if (splashWarmupStarted) return;
  splashWarmupStarted = true;
  let queued = 0;
  for (const row of CHAMPION_TABLE) {
    const id = Number(row[3]);
    if (!id || id > 9999) continue;
    const file = path.join(SPLASH_DIR, id + '.jpg');
    let stat = null;
    try { stat = fs.statSync(file); } catch {}
    if (stat && stat.isFile() && stat.size > 4096) continue;
    SPLASH_QUEUE.push({ id, file });
    queued += 1;
  }
  drainSplashQueue();
  console.log('[splash] warmup queued ' + queued + ' splash(es)');
}
function handleSplashApi(req, res, url) {
  const match = /^\/api\/splash\/(\d{1,4})(?:\.jpg)?$/.exec(url.pathname);
  if (!match) return json(res, 404, { error: 'not_found' });
  const id = Number(match[1]);
  if (!id || id > 9999) return json(res, 404, { error: 'not_found' });
  const file = path.join(SPLASH_DIR, id + '.jpg');
  let stat = null;
  try { stat = fs.statSync(file); } catch {}
  if (stat && stat.isFile() && stat.size > 4096) {
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=604800, immutable' });
    const stream = fs.createReadStream(file);
    stream.on('error', error => { if (!res.headersSent) json(res, 500, { error: error.message }); else res.destroy(); });
    stream.pipe(res);
    return;
  }
  queueSplashDownload(id, file, true);
  res.writeHead(302, { Location: 'https://cdn.communitydragon.org/latest/champion/' + id + '/splash-art/centered', 'Cache-Control': 'no-store' });
  res.end();
}
// 只接受回环 Host：服务虽绑定 127.0.0.1，但 DNS rebinding 可让恶意网页以自己的域名
// 打到本机端口；Host 校验与同源策略共同挡住这类绕过（127.0.0.1/localhost/[::1] 之外一律 403）。
const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const server = http.createServer((req,res)=>{
  if (!LOOPBACK_HOST_RE.test(String(req.headers.host || ''))) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (url.pathname === '/api/series' && req.method === 'GET') return json(res, 200, { ok: true, series: state.series || activeSeriesStore().snapshot() });
  if (url.pathname === '/api/mock' && req.method === 'GET') return json(res, 200, { ok: true, active: state.mode === 'mock', config: readMockConfig(), series: state.series, demo: state.demo });
  if (url.pathname === '/api/mock/config') {
    if (req.method === 'GET') return json(res, 200, { ok: true, config: readMockConfig() });
    readBody(req, res).then(body => {
      const saved = saveBroadcastConfig((body && body.config) || {}, mockConfigPath());
      if (state.mode === 'mock') { applyMockScript(); demoSeriesStart(); broadcast(); }
      json(res, 200, { ok: true, config: saved });
    }).catch(error => { if (!res.headersSent) json(res, error.statusCode || 500, { ok: false, error: error.message }); });
    return;
  }
  if (url.pathname === '/api/mock/start' && req.method === 'POST') {
    readBody(req, res).then(body => {
      // 允许「配置 + 开演」一步到位：先落模拟配置，再按它生成剧本。
      if (body && body.config) saveBroadcastConfig(body.config, mockConfigPath());
      startMockSession();
      state.demo = { ...state.demo, playing: body && body.paused ? false : true };
      json(res, 200, { ok: true, mode: state.mode, series: state.series, demo: state.demo });
    }).catch(error => { if (!res.headersSent) json(res, error.statusCode || 500, { ok: false, error: error.message }); });
    return;
  }
  if (url.pathname === '/api/mock/exit' && req.method === 'POST') {
    readBody(req, res).then(() => {
      exitMockSession();
      json(res, 200, { ok: true, mode: state.mode, series: state.series });
    }).catch(error => { if (!res.headersSent) json(res, error.statusCode || 500, { ok: false, error: error.message }); });
    return;
  }
  if (url.pathname === '/api/demo') {
    if (req.method === 'GET') return json(res, 200, { ok: true, demo: state.demo, loop: mockDemo.LOOP_MS, stages: mockDemo.LOOP });
    readBody(req, res).then(body => {
      const action = String((body && body.action) || '');
      if (action === 'play') state.demo.playing = true;
      else if (action === 'pause') state.demo.playing = false;
      else if (action === 'restart') {
        // 重播 = 从头演一场新比赛，系列赛大分/局数也要归零，不能带着上一轮的 1:0 继续演。
        state.demo.elapsed = 0; state.demo.stage = 'lobby'; state.demo.playing = true;
        try { mockSeriesStore.reset(); } catch (error) { /* 忽略：重置失败不影响剧本重播 */ }
        demoSeriesStart();
      }
      else if (action === 'seek') {
        const at = Number(body && body.at);
        if (!Number.isFinite(at) || at < 0 || at >= mockDemo.LOOP_MS) throw badRequest('invalid_seek');
        state.demo.elapsed = at;
        state.demo.playing = false;
      } else if (action === 'speed') {
        const speed = Number(body && body.speed);
        if (![1, 2, 4].includes(speed)) throw badRequest('invalid_speed');
        state.demo.speed = speed;
      } else throw badRequest('invalid_action');
      applyDemoScene(mockDemo.sceneAt(state.demo.elapsed), state.demo.stage);
      broadcast();
      json(res, 200, { ok: true, demo: state.demo });
    }).catch(error => { if (!res.headersSent) json(res, error.statusCode || 500, { ok: false, error: error.message }); });
    return;
  }
  if (url.pathname.startsWith('/api/series/') && req.method === 'POST') {
    readBody(req, res).then(body => {
      const action = url.pathname.slice('/api/series/'.length);
      // 手动动系列赛就暂停演示剧本，否则下一秒就被剧本推进覆盖。
      if (state.demo) state.demo.playing = false;
      const store = activeSeriesStore();
      let series;
      if (action === 'start') series = store.start(body || {});
      else if (action === 'game') series = store.recordGame(body || {});
      else if (action === 'next') series = store.nextGame();
      else if (action === 'end') series = store.end();
      else if (action === 'reset') series = store.reset();
      else throw badRequest('invalid_action');
      // 手动收尾 = 演示循环到此为止；手动开局/重置 = 继续跟着剧本走。
      if (action === 'end') demoSeriesHeld = state.mode === 'mock';
      else if (action === 'start' || action === 'reset') demoSeriesHeld = false;
      state.series = store.snapshot(series);
      broadcast();
      json(res, 200, { ok: true, series: state.series });
    }).catch(error => { if (!res.headersSent) json(res, error.statusCode || 500, { ok: false, error: error.message }); });
    return;
  }
  if (url.pathname === '/health') return json(res,200,{ok:true,mode:state.mode,phase:state.phase});
  if (url.pathname === '/api/state') return json(res,200,cloneState());
  if (url.pathname === '/api/highlights') { handleHighlightsApi(req, res, url, { json, state }); return; }
  if (url.pathname === '/api/broadcast/cue') { handleBroadcastCueApi(req, res, url, { readBody, json, broadcast }); return; }
  if (url.pathname === '/api/mvp' && (req.method === 'POST' || req.method === 'GET')) {
    if (req.method === 'GET') return json(res, 200, { mvp: state.mvp });
    readBody(req, res).then(body => {
      const name = String(body && body.name || '').trim();
      const team = String(body && body.team || '').trim().toLowerCase();
      if (!name || (team !== 'blue' && team !== 'red')) {
        // 清除选择：控台撤回 MVP 时页面回到待评选占位，OBS 回到赛后场景。
        state.mvp = null;
        broadcast();
        switchMvpScene(false);
        json(res, 200, { mvp: null });
        return;
      }
      const pgPlayers = state.postGame && Array.isArray(state.postGame.players) ? state.postGame.players : [];
      const pool = pgPlayers.length ? pgPlayers : (Array.isArray(state.players) ? state.players : []);
      const hit = pool.find(p => p && String(p.name || '') === name && (p.team === team))
        || pool.find(p => p && String(p.champion || '') === name && p.team === team);
      if (!hit) { json(res, 400, { error: '候选选手不存在（无赛后/局内数据）' }); return; }
      state.mvp = {
        name: String(hit.name || ''),
        team: hit.team === 'red' ? 'red' : 'blue',
        champion: String(hit.champion || ''),
        championId: Number(hit.championId) || 0,
        at: Date.now()
      };
      broadcast();
      switchMvpScene(true);
      json(res, 200, { mvp: state.mvp });
    }).catch(error => { if (!res.headersSent) json(res, error.statusCode || 500, { ok: false, error: error && error.message ? error.message : 'invalid_request' }); });
    return;
  }
  if (url.pathname === '/api/director/rules') { handleDirectorApi(req, res, url, { readBody, json, state, engine: directorEngine, saveConfig, broadcast }); return; }
  if (url.pathname === '/api/broadcast-config') { handleBroadcastConfigApi(req, res, url, { readBody, json, broadcast, state }); return; }
  if (url.pathname === '/api/uploads/logo' && req.method === 'POST') { handleLogoUploadApi(req, res, url, { json }); return; }
  if (url.pathname === '/api/hud-calib') { handleHudCalibApi(req, res, url); return; }
  if (url.pathname === '/api/hud-layout') { handleHudLayoutApi(req, res, url, broadcastLayout); return; }
  if (url.pathname === '/api/lcu-config') {
    if (req.method === 'GET') return json(res, 200, publicLcuConfig());
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method_not_allowed' });
    readBody(req, res).then(body => {
      const source = body && typeof body === 'object' ? body : {};
      const raw = String(source.raw == null ? '' : source.raw).trim();
      const mode = raw || source.mode === 'manual' ? 'manual' : 'auto';
      let lockfilePath = String(source.lockfilePath == null ? '' : source.lockfilePath).trim();
      let port = source.port == null || source.port === '' ? null : Number(source.port);
      let tokenValue = Object.prototype.hasOwnProperty.call(source, 'token') ? String(source.token == null ? '' : source.token).trim() : undefined;
      if (raw) {
        const parsed = parseManualLcuInput(raw);
        if (parsed.error) return json(res, 400, { ok: false, error: parsed.error });
        lockfilePath = parsed.lockfilePath || '';
        port = parsed.port == null ? null : parsed.port;
        tokenValue = parsed.token || '';
      }
      const current = getLcuConfig();
      const token = tokenValue === undefined ? '' : tokenValue;
      if (mode === 'manual') {
        if (!lockfilePath && (!Number.isInteger(port) || port <= 0 || port > 65535)) {
          return json(res, 400, { ok: false, error: 'manual_requires_lockfile_or_port' });
        }
        if (!lockfilePath && !token && !(current.mode === 'manual' && current.port === port && current.token)) {
          return json(res, 400, { ok: false, error: 'manual_token_required' });
        }
      }
      const saved = setLcuConfig({ mode, lockfilePath, port, ...(tokenValue === undefined ? {} : { token: tokenValue }) });
      lcuConnections.invalidate();
      lastLcuDiscovery = null;
      broadcast();
      json(res, 200, { ok: true, lcu: saved });
    }).catch(error => json(res, 400, { ok: false, error: error.message }));
    return;
  }
  if (url.pathname === '/api/lcu-detect') {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method_not_allowed' });
    (async () => {
      const detail = await discoverLcuConnectionDetailed();
      const trace = Array.isArray(detail.trace) ? detail.trace.slice() : [];
      let connection = detail.connection || null;
      let probe = connection ? await probeLcu(connection) : null;
      if ((!probe || !probe.ok) && (!connection || connection.source !== 'startup_args')) {
        let commandLine = '';
        try { commandLine = await findClientCommandLine(); } catch {}
        const alt = parseRiotClientArgs(commandLine);
        trace.push({ step: '进程命令行重试', status: alt ? 'hit' : 'miss', detail: alt ? '--app-port=' + alt.port : '未读到启动参数' });
        if (alt) {
          const altProbe = await probeLcu(alt);
          if (altProbe.ok) { connection = alt; probe = altProbe; }
        }
      }
      lastLcuDiscovery = {
        at: Date.now(),
        trace,
        connection: connection ? { port: connection.port, source: connection.source || 'auto' } : null
      };
      if (!connection) {
        broadcast();
        return json(res, 200, { ok: false, error: 'lcu_not_found', hint: '没有找到正在运行的 League 客户端：请先启动客户端（登录到大厅即可），再点一次。', trace });
      }
      if (!probe || !probe.ok) {
        broadcast();
        return json(res, 200, {
          ok: false,
          error: 'lcu_unreachable',
          port: connection.port,
          source: connection.source || 'auto',
          reason: probe ? probe.reason : 'probe_failed',
          hint: probe && probe.hint ? probe.hint : '端口有响应但连不上；客户端可能刚重启，等它进大厅后再点一次。',
          trace
        });
      }
      const saved = setLcuConfig({ mode: 'auto' });
      lcuConnections.invalidate();
      broadcast();
      json(res, 200, { ok: true, port: connection.port, source: connection.source || 'auto', phase: probe.phase, lcu: saved, trace });
    })().catch(error => { if (!res.headersSent) json(res, 500, { ok: false, error: error && error.message ? error.message : 'detect_failed' }); });
    return;
  }
  if (url.pathname === '/api/sources') {
    const force = url.searchParams.get('refresh') === '1';
    const lockfile = process.env.RIOT_LOCKFILE || path.join(process.env.LOCALAPPDATA || '', 'Riot Games', 'Riot Client', 'Config', 'lockfile');
    const manualMode = getLcuConfig().mode === 'manual';
    const enrichLcu = probe => {
      if (!probe || typeof probe !== 'object') return probe;
      const info = lastLcuDiscovery || {};
      const trace = Array.isArray(info.trace) ? info.trace : [];
      const missSteps = trace.filter(item => item && item.status !== 'hit');
      const lastMiss = missSteps.length ? missSteps[missSteps.length - 1] : null;
      return Object.assign({}, probe, {
        trace,
        stage: probe.ok ? null : (lastMiss ? lastMiss.step : (trace.length ? null : '尚未执行连接发现')),
        discovery: probe.discovery || (info.connection && info.connection.source) || null,
        hint: probe.hint || ''
      });
    };
    const lcuProbe = getLcuConnection(force).then(c => {
      if (c) return probeLcu(c);
      // 手动模式失败时绝不能回退到默认 lockfile，否则会显示一个用户没指定的连接。
      if (manualMode) {
        const info = lastLcuDiscovery || {};
        const reason = info.manualReason || 'manual_config_missing';
        const labels = {
          manual_config_missing: '手动连接未配置',
          manual_lockfile_unreadable: 'lockfile 读不到或格式不对',
          manual_token_missing: '端口方式缺少 token'
        };
        const hints = {
          manual_config_missing: '请展开「手动连接 LCU」填写 lockfile 路径，或端口 + remoting-auth-token。',
          manual_lockfile_unreadable: '检查路径是否指向 Riot Client/Config/lockfile，且文件存在。',
          manual_token_missing: '端口方式需要 remoting-auth-token。'
        };
        return { ok: false, source: 'lcu', reason: labels[reason] || reason, hint: hints[reason] || '请检查「手动连接 LCU」配置。' };
      }
      return probeLcu(lockfile);
    });
    Promise.all([lcuProbe, probeLiveClient({ url: LIVE_CLIENT_URL })]).then(results => {
      const list = Array.isArray(results) ? results.slice() : results;
      if (Array.isArray(list) && list[0] && list[0].source === 'lcu') list[0] = enrichLcu(list[0]);
      json(res, 200, { results: list, live: state.live });
    }).catch(error => json(res, 500, { error: error.message }));
    return;
  }
  if (url.pathname === '/api/diagnostics' && req.method === 'GET') {
    const info = lastLcuDiscovery || {};
    const trace = Array.isArray(info.trace) ? info.trace : [];
    const missSteps = trace.filter(item => item && item.status !== 'hit');
    const lastMiss = missSteps.length ? missSteps[missSteps.length - 1] : null;
    const obsConfig = getObsConfig() || {};
    buildDiagnostics({ port: PORT, state, dataDir, trace, stage: lastMiss ? lastMiss.step : null, obsUrl: obsConfig.url || '', lcuConfig: publicLcuConfig() })
      .then(text => {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': 'attachment; filename="khada-jhin-diagnostics.txt"', 'Cache-Control': 'no-store' });
        res.end(text);
      })
      .catch(error => json(res, 500, { error: error.message }));
    return;
  }
  if (url.pathname === '/api/replay' && req.method === 'GET') { replay.readReplayState().then(result => json(res, 200, result)).catch(error => json(res, 500, { connected: false, error: error.message })); return; }
  if (url.pathname === '/api/replay/camera' && req.method === 'POST') { readBody(req, res).then(body => replay.setCamera(body)).then(result => json(res, 200, { ok: true, result })).catch(error => json(res, error.statusCode || 500, { ok: false, error: error.message })); return; }
  if (url.pathname === '/api/replay/playback' && req.method === 'POST') { readBody(req, res).then(body => replay.setPlayback(body)).then(result => json(res, 200, { ok: true, result })).catch(error => json(res, error.statusCode || 500, { ok: false, error: error.message })); return; }
  if (url.pathname === '/api/replay/sequence' && req.method === 'POST') { readBody(req, res).then(body => replay.playSequence(body.frames || body)).then(result => json(res, 200, { ok: true, result })).catch(error => json(res, error.statusCode || 500, { ok: false, error: error.message })); return; }
  if (url.pathname === '/api/obs' && req.method === 'GET') return json(res, 200, obs.snapshot());
  if (url.pathname === '/api/obs/scene' && req.method === 'POST') { readBody(req, res).then(body => obs.setScene(normalizeSceneName(body && body.sceneName))).then(snapshot => { state.obs = snapshot; broadcast(); json(res, 200, { ok: true, obs: snapshot }); }).catch(error => json(res, error.statusCode || 500, { ok: false, error: error.message })); return; }
  if (url.pathname === '/api/obs/autoswitch' && req.method === 'POST') { readBody(req, res).then(body => { state.autoSwitch = normalizeAutoSwitch(body); saveConfig(); broadcast(); json(res, 200, { ok: true, autoSwitch: state.autoSwitch }); }).catch(error => json(res, error.statusCode || 500, { ok: false, error: error.message })); return; }
  // 像素读条（t23）：内部写接口，只收本机来源、不设 CORS 头，由 tools/pixel-bars-bridge.cjs 喂数据。
  if (url.pathname === '/api/pixel-bars' || url.pathname === '/api/pixel-bars/status') { handlePixelBarsApi(req, res, url, { store: pixelBars, onUpdate: onPixelBarsUpdate }); return; }
  // 协议流（t30）：同样是内部写接口，只收本机来源、不设 CORS 头，由同机解码器进程喂数据。
  if (url.pathname === '/api/protocol-feed' || url.pathname === '/api/protocol-feed/status') { handleProtocolFeedApi(req, res, url, { store: protocolFeed, onUpdate: onProtocolFeedUpdate }); return; }
  // 屏幕经济面板 OCR：内部写接口，只收本机来源、不设 CORS 头，由 tools/pixel-bars/econ_ocr.py 喂数据。
  if (url.pathname === '/api/econ-ocr' || url.pathname === '/api/econ-ocr/status') { handleEconOcrApi(req, res, url, { store: econOcrStore, onUpdate: onEconOcrUpdate }); return; }
  // 回放上传：内部接口，只收本机来源，把赛后页数据换成 .rofl 官方统计真值。
  if (url.pathname === '/api/replay-result' || url.pathname === '/api/replay-result/status') { handleReplayResultApi(req, res, url, { json, broadcast }); return; }
  if (url.pathname.startsWith('/api/obs/')) { handleObsApi(req, res, url, { obs, json, readBody, broadcast, state, port: PORT, getObsConfig, setObsConfig, saveConfig, onObsConnected: () => { lastAutoPhase = null; }, onObsConfigChanged: () => ocrSupervisor.restartAll() }); return; }
  if (url.pathname === '/api/datadragon-url') { try { return json(res, 200, { url: dataDragonUrl(url.searchParams.get('version') || DEFAULT_VERSION, url.searchParams.get('kind') || 'champion', url.searchParams.get('id') || 'Ahri') }); } catch (error) { return json(res, 400, { error: error.message }); } }
  if (url.pathname === '/events') {
    res.writeHead(200, {'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});
    res.write(`data: ${JSON.stringify(cloneState())}\n\n`);
    addSseClient(res);
    // 连上来的是谁（OBS 的 CEF、浏览器、编辑页）——排查「保存了但画面没变」时先看这一行。
    console.log('[sse] client +' + clients.size + ' ua=' + String(req.headers['user-agent'] || '?').slice(0, 200));
    req.on('close',()=>{ clients.delete(res); console.log('[sse] client -' + clients.size); });
    return;
  }
  if (url.pathname === '/api/hud-toggle' && req.method === 'POST') { if (state.broadcastConfig && state.broadcastConfig.hudKeyHook === false) return json(res, 200, { ok: false, disabled: true, hudHidden: state.hudHidden }); state.hudHidden = !state.hudHidden; broadcast(); return json(res, 200, { ok: true, hudHidden: state.hudHidden }); }
  if (url.pathname === '/api/phase' && req.method === 'POST') { readBody(req, res).then(body => { state.phase = normalizePhase(body && body.phase); if (state.mode === 'mock') state.demo.playing = false; broadcast(); json(res,200,{ok:true,phase:state.phase}); }).catch(error => { if (!res.headersSent) json(res, error.statusCode || 500, { ok: false, error: error.message }); }); return; }
  if (url.pathname === '/api/config' && req.method === 'POST') { readBody(req, res).then(body => { if (body.tournamentName !== undefined) state.tournamentName = normalizeTournamentName(body.tournamentName); if (body.mode !== undefined) { if (body.mode !== 'mock' && body.mode !== 'live') throw badRequest('invalid_mode'); if (body.mode === 'mock') startMockSession(); else exitMockSession(); } if (body.phase !== undefined) state.phase = normalizePhase(body.phase); saveConfig(); broadcast(); json(res,200,{ok:true}); }).catch(error => { if (!res.headersSent) json(res, error.statusCode || 500, { ok: false, error: error.message }); }); return; }
  const sendPage = html => { res.setHeader('Content-Type','text/html; charset=utf-8'); res.setHeader('Cache-Control','no-store'); return res.end(html); };
  // 旧版/手填路径兼容：302 到当前页面，避免用户只看到 Not found。
  const LEGACY_ROUTE_REDIRECTS = {
    '/overlay/hud': '/overlay/hud-broadcast',
    '/overlay/result': '/broadcast/result',
    '/overlay/ingame': '/overlay/ingame-top',
    '/overlay/bp-broadcast': '/overlay/bp',
    '/broadcast/ingame-top': '/overlay/ingame-top',
    '/broadcast/ingame-bottom': '/overlay/ingame-bottom',
    '/broadcast/postgame': '/overlay/postgame',
    '/hud': '/overlay/hud-broadcast',
    '/result': '/broadcast/result',
    '/bp': '/overlay/bp',
    '/stage': '/broadcast/stage',
    '/mvp': '/broadcast/mvp',
    '/index.html': '/',
    '/console': '/'
  };
  if (Object.prototype.hasOwnProperty.call(LEGACY_ROUTE_REDIRECTS, url.pathname)) {
    res.writeHead(302, { Location: LEGACY_ROUTE_REDIRECTS[url.pathname], 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  if (url.pathname === '/') return sendPage(consolePage(PORT));
  if (url.pathname === '/overlay/hud-calibrate' || url.pathname === '/broadcast/hud-calibrate') return sendPage(hudCalibratePage());
  if (url.pathname === '/overlay/hud-editor' || url.pathname === '/broadcast/hud-editor') return sendPage(hudEditorPage());
  if (url.pathname === '/overlay/bp-broadcast' || url.pathname === '/broadcast/bp') { warmSplashPool(); return sendPage(bpBroadcastPage()); }
  if (url.pathname === '/overlay/hud-broadcast' || url.pathname === '/broadcast/hud') return sendPage(hudBroadcastPage());
  if (url.pathname === '/broadcast/result' || url.pathname === '/overlay/result-broadcast') return sendPage(resultBroadcastPage());
  if (url.pathname === '/broadcast/stage' || url.pathname === '/overlay/stage-broadcast') return sendPage(stageBroadcastPage());
  if (url.pathname === '/broadcast/mvp' || url.pathname === '/overlay/mvp-broadcast') return sendPage(mvpBroadcastPage());
  if (url.pathname === '/overlay/transition') return sendPage(transitionPage());
  if (url.pathname.startsWith('/overlay/')) { const type=url.pathname.split('/')[2]; if (OVERLAY_TYPES.includes(type)) return sendPage(overlayPage(type)); }
  if (url.pathname === '/styles.css') { serveStyles(res); return; }
  if (url.pathname.startsWith('/assets/')) { serveAsset(res, url.pathname.slice('/assets/'.length)); return; }
  if (url.pathname.startsWith('/api/splash/')) { handleSplashApi(req, res, url); return; }
  // API 未匹配返回 JSON（OBS/前端能直接读 error），页面返回带端口与可用地址清单的 HTML 404。
  if (url.pathname.startsWith('/api/')) { json(res, 404, { error: 'not_found', path: url.pathname, port: PORT }); return; }
  res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(notFoundPage(PORT, url.pathname));
});
// 监听失败属于启动期错误（例如端口被占用），必须显式退出并给出可读原因，
// 不能被上面的 uncaughtException 兜底吞掉而留下一个「进程活着但没在服务」的假象。
server.on('error', error => {
  console.error('[server] 无法监听 127.0.0.1:' + PORT + '：' + (error && error.message ? error.message : error));
  process.exit(1);
});
server.listen(PORT,'127.0.0.1',()=>console.log(`Khada Jhin running at http://127.0.0.1:${PORT}`));
// mock（演示）模式启动就是一轮剧本：没有进行中的比赛就先开一场，保证控台一打开就有比分和局数。
if (state.mode === 'mock') startMockSession();
startObsAutoConnect({ obs, getObsConfig, setObsConfig, onChange: () => { lastAutoPhase = null; broadcast(); } });
