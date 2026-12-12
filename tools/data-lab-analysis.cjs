'use strict';

// Resolve only local schema references. Never save response examples or defaults.
function declaredPaths(doc, route) {
  const resolve = x => x?.$ref?.startsWith('#/')
    ? x.$ref.slice(2).split('/').reduce((v,k)=>v?.[k],doc) : x;
  const response = resolve(doc.paths?.[route]?.get?.responses?.['200']);
  const root = response?.content?.['application/json']?.schema ||
    Object.values(response?.content || {})[0]?.schema || response?.schema;
  const paths = new Set();
  function visit(s,key,depth) {
    s = resolve(s);
    if (!s || depth>14) return;
    if (s.items) visit(s.items,key+'[]',depth+1);
    for (const next of [...(s.allOf||[]),...(s.oneOf||[]),...(s.anyOf||[])]) visit(next,key,depth+1);
    for (const [name,sub] of Object.entries(s.properties||{})) {
      if (!safe(name)) continue;
      const child = key ? key+'.'+name : name;
      paths.add(child);
      visit(sub,child,depth+1);
    }
  }
  visit(root,'',0);
  return [...paths].sort();
}
function safe(k) {
  return /^[a-zA-Z_][a-zA-Z0-9_]{0,79}$/.test(k) &&
    !/password|token|secret|auth|account|puuid|summonerid|chat|signature|__proto__|constructor/i.test(k);
}
function format(s) {
  if (!s) return 'empty';
  if (/^\d+$/.test(s)) return 'digits';
  if (/^[0-9a-f]{16,}$/i.test(s)) return 'hex-like';
  if (s.length>=24 && s.length%4===0 && /^[a-zA-Z0-9+/]+={0,2}$/.test(s)) return 'base64-like';
  return /^[\x20-\x7e]+$/.test(s) ? 'ascii' : 'unicode';
}
function inspector(report,hash) {
  const out = report.structure = Object.create(null);
  const previous = new Map();
  let doc;
  return (data,jobs,frame)=>{
    if (data.schema?.paths) doc = data.schema;
    frame.fieldChanges = {};
    for (const [key,value] of Object.entries(data)) {
      if (key==='schema') continue;
      const src = key.replace(/\d+$/,'');
      const route = jobs[key].split('?')[0];
      const group = out[src] ||= {route,responses:0,fields:Object.create(null)};
      group.responses++;
      const current = new Map();
      function walk(v,p,depth) {
        if (depth>16) return;
        const type = Array.isArray(v)?'array':v===null?'null':typeof v;
        const row = group.fields[p] ||= {types:[],present:0,changes:0,first:frame.tick,last:frame.tick};
        row.last = frame.tick;
        if (!row.types.includes(type)) row.types.push(type);
        if (!current.has(p)) {row.present++;current.set(p,[]);}
        const values = current.get(p);
        if (type==='string'||type==='array') {
          row.minLength = Math.min(row.minLength??Infinity,v.length);
          row.maxLength = Math.max(row.maxLength??0,v.length);
        }
        if (type==='string') {
          row.formats ||= [];
          const kind = format(v);
          if (!row.formats.includes(kind)) row.formats.push(kind);
        }
        if (type==='array') {
          values.push(v.length);
          for (const item of v) walk(item,p+'[]',depth+1);
        } else if (type==='object') {
          for (const [k,child] of Object.entries(v)) if (safe(k)) walk(child,p?p+'.'+k:k,depth+1);
        } else values.push(v);
      }
      walk(value,'',0);
      const prior = previous.get(key);
      const now = new Map(), added=[], removed=[];
      for (const [p,values] of current) {
        const digest = hash(JSON.stringify(values));
        now.set(p,digest);
        if (prior?.has(p) && prior.get(p)!==digest) group.fields[p].changes++;
        if (prior && !prior.has(p)) added.push(p);
      }
      if (prior) for (const p of prior.keys()) if (!now.has(p)) removed.push(p);
      if (added.length||removed.length) frame.fieldChanges[key]={added,removed};
      previous.set(key,now);
    }
    for (const g of Object.values(out)) {
      if (!doc) continue;
      g.declared ||= declaredPaths(doc,g.route);
      if (!g.declared.length) {g.comparison='no-property-schema';continue;}
      const actual = Object.keys(g.fields).filter(k=>k && !k.endsWith('[]'));
      g.undeclared = actual.filter(k=>!g.declared.includes(k));
      g.unobserved = g.declared.filter(k=>!actual.includes(k));
    }
  };
}

function audit(report) {
  const totals = report.audit = {compared:0,mismatches:0,futureFrames:0,maxFuture:0,segments:{}};
  const history = new Map();
  let segment;
  return f=>{
    if (f.time==null) return;
    if (segment!==f.segment) {history.clear();segment=f.segment;}
    const rows = Object.values(f.players).filter(p=>p.all);
    const kills = rows.length && rows.every(p=>Number.isFinite(p.all['scores.kills']))
      ? rows.reduce((n,p)=>n+p.all['scores.kills'],0) : null;
    const snapshot = f.audit = {time:f.time,kills};
    for (const [src,events] of Object.entries(f.events)) {
      const map = history.get(src)||new Map();
      history.set(src,map);
      for (const e of events.changes) map.set(e.id,e);
      if (events.sequence.some(id=>id==null||!map.has(id))) continue;
      const tally = snapshot[src] = {future:0,ChampionKill:0};
      for (const id of new Set(events.sequence)) {
        const e = map.get(id);
        if (e.time!=null && e.time>f.time+0.5) {tally.future++;continue;}
        if (/^(ChampionKill|DragonKill|BaronKill|HeraldKill|HordeKill|TurretKilled)$/.test(e.type))
          tally[e.type]=(tally[e.type]||0)+1;
      }
    }
    const future = Math.max(snapshot.all?.future||0,snapshot.events?.future||0);
    if (future) totals.futureFrames++;
    totals.maxFuture=Math.max(totals.maxFuture,future);
    if (kills!=null && snapshot.all) {
      totals.compared++;
      if (kills!==snapshot.all.ChampionKill) totals.mismatches++;
    }
    const s = totals.segments[segment] ||= {first:snapshot};
    s.last=snapshot;
  };
}
module.exports={inspector,audit};

function matchReplay(frame) {
  const fs=require('node:fs'), path=require('node:path');
  const {parseRoflResult,buildRoflPostGame}=require('../src/rofl-result');
  const dir=path.join(require('node:os').homedir(),'Documents','League of Legends','Replays');
  const roster=Object.values(frame.players).filter(p=>p.hero && p.team);
  if (!frame.playback?.length || roster.length<9) return {status:'insufficient'};
  if (!fs.existsSync(dir)) return {status:'no-folder'};
  const matches=[];
  const files=fs.readdirSync(dir).filter(n=>/\.rofl$/i.test(n))
    .map(n=>path.join(dir,n)).map(file=>({file,stat:fs.lstatSync(file)}))
    .filter(x=>x.stat.isFile() && x.stat.size<100000000)
    .sort((a,b)=>b.stat.mtimeMs-a.stat.mtimeMs).slice(0,20);
  for (const {file} of files) {
    try {
      const parsed=parseRoflResult(fs.readFileSync(file));
      if (Math.abs(parsed.gameLengthMs/1000-frame.playback.length)>10) continue;
      const result=buildRoflPostGame(parsed);
      const keys=result.players.map(p=>p.team+':'+p.champion.toLowerCase());
      if (!roster.every(p=>{
        const i=keys.indexOf((p.team==='ORDER'?'blue':'red')+':'+p.hero.split('_').at(-1).toLowerCase());
        if (i<0) return false;
        keys.splice(i,1);
        return true;
      })) continue;
      const totals={};
      for (const [side,t] of Object.entries(result.teams)) {
        const rows=parsed.stats.filter(r=>String(r.TEAM)===(side==='blue'?'100':'200'));
        const sum=k=>rows.length && rows.every(r=>r[k]!=null && r[k]!=='' && Number.isFinite(+r[k])) ? rows.reduce((n,r)=>n+Number(r[k]),0):null;
        totals[side]={kills:sum('CHAMPIONS_KILLED'),towers:t.towers,dragons:sum('DRAGON_KILLS'),
          barons:sum('BARON_KILLS'),grubs:sum('HORDE_KILLS'),heralds:sum('RIFT_HERALD_KILLS')};
      }
      matches.push({seconds:parsed.gameLengthMs/1000,heroes:roster.length,totals});
    } catch { /* Ignore incompatible and incomplete replay files. */ }
  }
  return matches.length===1 ? {status:'candidate',...matches[0]} : {status:matches.length?'ambiguous':'none'};
}
module.exports.matchReplay=matchReplay;
