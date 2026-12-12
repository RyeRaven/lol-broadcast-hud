'use strict';
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const {createHmac, randomBytes} = require('node:crypto');
const {setTimeout: sleep} = require('node:timers/promises');

function get(route) {
  return new Promise(resolve => {
    const req = https.get({hostname:'127.0.0.1', port:2999, path:route,
      rejectUnauthorized:false, agent:false}, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        raw += chunk;
        if (raw.length > 4000000) req.destroy();
      });
      res.on('error', () => resolve({status:'interrupted'}));
      res.on('end', () => {
        try { resolve({status:res.statusCode, data:JSON.parse(raw)}); }
        catch { resolve({status:res.statusCode === 200 ? 'invalid' : res.statusCode}); }
      });
    });
    const timer = setTimeout(() => req.destroy(), 1600);
    req.on('close', () => clearTimeout(timer));
    req.on('error', () => resolve({status:'offline'}));
  });
}

const live = '/liveclientdata/';
const routes = {all:live+'allgamedata', list:live+'playerlist', active:live+'activeplayer',
  events:live+'eventdata', game:live+'gamestats', playback:'/replay/playback'};
const number = v => Number.isFinite(v) ? v : null;
const names = p => [p?.riotId,p?.summonerName,p?.riotIdGameName].filter(x => typeof x === 'string' && x);
const secret = /password|token|secret|auth|account|puuid|summonerid|riotid|summonername|chat|signature/i;

// Keep numeric and boolean telemetry, never arbitrary string values.
function metrics(obj, prefix='', out={}) {
  for (const [k,v] of Object.entries(obj || {})) {
    if (secret.test(k) || !/^[a-zA-Z0-9_]+$/.test(k)) continue;
    const key = prefix ? prefix+'.'+k : k;
    if (Number.isFinite(v) || typeof v === 'boolean') out[key] = v;
    else if (v && typeof v === 'object') metrics(v,key,out);
  }
  return out;
}

function collector(request=get) {
  const salt = randomBytes(32);
  const hash = s => s ? createHmac('sha256',salt).update(String(s)).digest('hex').slice(0,12) : null;
  let legacy = false, roster = [], tick = 0, previous = null, segment = 1, schema = false;
  const seen = new Map();
  const report = {samples:0,online:0,segments:1,status:{},cs:{},differences:0,
    events:{},markers:[],fields:[],activeIds:[],routes:[]};
  report.version = 2;
  const {inspector,audit} = require('./data-lab-analysis.cjs');
  const inspect = inspector(report,hash), reconcile = audit(report);
  const fields = new Set();
  async function sample() {
    const start = Date.now(), status = {}, elapsed = {}, data = {};
    const jobs = {...routes};
    if (tick%5===0) {
      jobs.activeName=live+'activeplayername';
      jobs.abilities=live+'activeplayerabilities';
      jobs.runes=live+'activeplayerrunes';
    }
    if (!schema && tick%10 === 0) jobs.schema = '/swagger/v3/openapi.json';
    // Use previous roster to start all reads in the same sampling window.
    const ids = [];
    roster.forEach((p,i) => {
      const id = (legacy && p.summonerName) || names(p)[0];
      if (!id) return;
      ids[i] = hash(names(p)[0]);
      const query = p.riotId && !(legacy && p.summonerName) ? 'riotId=' : 'summonerName=';
      const suffix = '?'+query+encodeURIComponent(id);
      jobs['score'+i] = live+'playerscores'+suffix;
      if (i===tick%roster.length) {
        jobs.items=live+'playeritems'+suffix;
        jobs.mainRunes=live+'playermainrunes'+suffix;
        jobs.spells=live+'playersummonerspells'+suffix;
      }
    });
    await Promise.all(Object.entries(jobs).map(async ([key,url]) => {
      const r = await request(url);
      status[key] = r.status;
      elapsed[key] = Date.now()-start;
      const label = key.replace(/[0-9]+$/,'')+' '+r.status;
      report.status[label] = (report.status[label]||0)+1;
      if (r.status === 200 && (r.data && typeof r.data === 'object' || key==='activeName' && typeof r.data==='string')) data[key] = r.data;
    }));
    if (status.score0 && [400,404,422].includes(status.score0) && !ids.some((_,i)=>status['score'+i]===200)) legacy = !legacy;
    tick++;
    report.samples++;
    if (data.schema?.paths) {
      schema = true;
      report.routes = Object.keys(data.schema.paths).filter(x=>/^\/(liveclientdata|replay)\/[a-zA-Z0-9_/-]+$/.test(x));
    }
    const all = data.all || {};
    const time = number(all.gameData?.gameTime) ?? number(data.game?.gameTime) ?? number(data.playback?.time);
    if (time !== null) {
      report.online++;
      if (previous !== null && time < previous-0.5) {
        report.segments = ++segment;
        seen.clear();
      }
      previous = time;
    }
    const frame = {mode:/^[A-Z0-9_]+$/.test(data.game?.gameMode||"") ? data.game.gameMode : null,tick,start,time,segment,status,elapsed,game:metrics(data.game),playback:metrics(data.playback),
      players:{},active:{},events:{},differences:[]};
    const capture = (source,obj) => {
      const values = metrics(obj);
      for (const k of Object.keys(values)) fields.add(source+'.'+k.replace(/\.\d+\./g,'.[].'));
      return values;
    };
    const list = Array.isArray(data.list) ? data.list : [];
    const players = Array.isArray(all.allPlayers) ? all.allPlayers : [];
    roster = (players.length ? players : list).slice(0,24);
    const aliases = new Map();
    for (const p of roster) for (const n of names(p)) {
      const id = hash(names(p)[0]);
      aliases.set(n,aliases.has(n) && aliases.get(n)!==id ? null : id);
    }
    const identity = n => aliases.has(n) ? aliases.get(n) : hash(n);
    for (const [src,p] of Object.entries({allActive:all.activePlayer,active:data.active})) {
      if (!p) continue;
      const id = identity(names(p)[0]);
      if (id && !report.activeIds.includes(id)) report.activeIds.push(id);
      frame.active[src] = {id,values:capture(src,p)};
    }
    function add(id,src,p,cs) {
      if (!id || !p) return;
      const row = frame.players[id] ||= {cs:{}};
      row[src] = capture(src,p);
      if (['ORDER','CHAOS'].includes(p.team)) row.team = p.team;
      if (/^game_character_displayname_[a-z0-9]+$/i.test(p.rawChampionName)) row.hero = p.rawChampionName;
      if (!Number.isFinite(cs)) return;
      row.cs[src] = cs;
      const stat = report.cs[src] ||= {count:0,nonMultiplesOfTen:0};
      stat.count++;
      if (cs%10) stat.nonMultiplesOfTen++;
    }
    for (const [src,arr] of Object.entries({all:players,list})) {
      for (const p of arr) add(identity(names(p)[0]),src,p,p?.scores?.creepScore);
    }
    ids.forEach((id,i)=>add(id,'score',data['score'+i],data['score'+i]?.creepScore));
    for (const [id,row] of Object.entries(frame.players)) {
      if (new Set(Object.values(row.cs)).size>1) {
        report.differences++;
        frame.differences.push(id);
      }
    }
    for (const [src,arr] of Object.entries({all:all.events?.Events,events:data.events?.Events})) {
      if (!Array.isArray(arr)) continue;
      const stats = report.events[src] ||= {new:0,changed:0,gapSamples:0};
      const changes = [], sequence = [];
      for (const e of arr) {
        if (!e) continue;
        const event = {id:number(e.EventID),time:number(e.EventTime),
          type:/^[A-Za-z]+$/.test(e.EventName||'') ? e.EventName : 'unknown',
          dragon:/^[A-Za-z]+$/.test(e.DragonType||'') ? e.DragonType : null,
          killer:identity(e.KillerName),victim:identity(e.VictimName),
          assists:Array.isArray(e.Assisters) ? e.Assisters.map(identity) : []};
        const raw = JSON.stringify(event);
        const key = src+':'+(event.id ?? raw);
        sequence.push(event.id);
        if (seen.get(key) === raw) continue;
        stats[seen.has(key)?'changed':'new']++;
        seen.set(key,raw);
        changes.push(event);
      }
      const unique = [...new Set(sequence.filter(Number.isFinite))].sort((a,b)=>a-b);
      const gaps = unique.filter((id,i)=>i && id>unique[i-1]+1);
      if (gaps.length) stats.gapSamples++;
      frame.events[src] = {sequence,gaps,changes};
    }
    report.fields = [...fields].sort();
    if (typeof data.activeName==='string') frame.selectedId=identity(data.activeName);
    frame.extraPlayer=ids[tick>0 ? (tick-1)%ids.length : 0] || null;
    frame.extra={};
    for (const k of ['abilities','runes','items','mainRunes','spells']) {
      if (data[k]) frame.extra[k]=capture(k,data[k]);
    }
    inspect(data,jobs,frame);
    reconcile(frame);
    return frame;
  }
  return {sample,report};
}
module.exports = {collector};

async function run() {
  const folder = path.resolve(__dirname,'../.tmp/data-lab',new Date().toISOString().replace(/[:.]/g,'-'));
  fs.mkdirSync(folder,{recursive:true});
  const write = (name,s) => fs.writeFileSync(path.join(folder,name),s);
  const log = obj => fs.appendFileSync(path.join(folder,'frames.jsonl'),JSON.stringify(obj)+'\n');
  const {sample,report} = collector();
  let stop = false, last = null, replayFrame;
  const labels = ['','选中英雄','切换视角','切换记分板','目标击杀','暂停或变速','回退或跳转','其他'];
  console.log('Khada Jhin Data Lab v2   '+folder);
  console.log('在此窗口按数字键标记，Q 停止。无需回车。');
  labels.forEach((label,i)=>{if(i) console.log(i+' '+label);});
  const input = process.stdin;
  if (input.isTTY) input.setRawMode(true);
  input.on('data',buf=>{
    for (const k of buf.toString().toLowerCase()) {
      if (k==='q'||k==='\x03') stop=true;
      if (!/^[1-7]$/.test(k)) continue;
      const marker = {at:Date.now(),lastSampleTime:last,label:labels[k]};
      log(marker);
      report.markers.push(marker);
      console.log('已标记 '+marker.label);
    }
  });
  process.on('SIGINT',()=>{stop=true;});
  function save() {
    write('report.json',JSON.stringify(report,null,2));
    write('summary.txt',[
      ...(report.replay ? ['本地录像候选（仅按阵容和时长匹配，不代表已确认） '+JSON.stringify(report.replay)] : []),
      'Data Lab v2 | 字段类型、长度和格式见 report.json 的 structure，格式特征不能证明加密。',
      '可对账 '+report.audit.compared+' 轮，击杀总数与事件数不一致 '+report.audit.mismatches+' 轮。',
      '未来事件出现 '+report.audit.futureFrames+' 轮，单轮最多 '+report.audit.maxFuture+' 条（容差 0.5 秒）。',
      '逐人附加接口轮流采样，变化可能来自不同玩家。事件只作对照，不替代实时比分。',
      ...Object.entries(report.structure).map(([k,g])=>k+' 成功 '+g.responses+' 次，结构路径 '+Object.keys(g.fields).length+' 个，'+(g.declared?.length ? '声明外 '+g.undeclared.length+' 个，未观察到 '+g.unobserved.length+' 个' : '无可比声明')),
      '采样轮数 '+report.samples+'，有游戏时间 '+report.online+'，时间分段 '+report.segments,
      ...Object.entries(report.cs).map(([k,v])=>k+' 补刀样本 '+v.count+'，非整十 '+v.nonMultiplesOfTen),
      '同轮同人补刀差异 '+report.differences+'（需排除采样时差）',
      'activePlayer 匿名身份数 '+report.activeIds.length,
      ...Object.entries(report.events).map(([k,v])=>k+' 新事件 '+v.new+'，内容变化 '+v.changed+'，ID 不连续轮数 '+v.gapSamples),
      '事件编号连续也可能缺事件。回退会重新计数。补刀整十不能证明取整规则。',
      '候选字段（只表示字段出现，不代表十人均可用）',
      ...report.fields.filter(k=>/health|gold|mana|resource|shield|experience|\.xp$|creepScore/i.test(k))
    ].join('\r\n'));
  }
  try {
    while (!stop) {
      const frame = await sample();
      last = frame.time;
      if (frame.playback.length && Object.keys(frame.players).length) replayFrame=frame;
      log(frame);
      save();
      if (frame.tick%5===1) console.log('#'+frame.tick+' 游戏秒 '+(last?.toFixed(1)??'等待游戏')+
        ' 人数 '+Object.keys(frame.players).length+' 补刀独立接口 '+(frame.status.score0??'-')+' 差异 '+report.differences);
      await sleep(Math.max(0,1000-(Date.now()-frame.start)));
    }
  } finally {
    if (input.isTTY) input.setRawMode(false);
    input.pause();
    if (replayFrame) {
      try { report.replay=require('./data-lab-analysis.cjs').matchReplay(replayFrame); }
      catch { report.replay={status:'unreadable'}; }
    }
    save();
    console.log('已保存 '+folder);
  }
}
if (require.main === module) run().catch(()=>{console.error('采集失败，请检查磁盘空间和目录权限。');process.exitCode=1;});
