'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {collector} = require('../tools/data-lab.cjs');
test('lab compares scores, tracks event revisions and rewinds without storing player identifiers',async()=>{
  const d = structuredClone(require('./fixtures/live-real-game.json'));
  const p = d.allPlayers[0];
  p.riotId = 'privateName#123';
  p.token = 'privateToken';
  d.gameData.gameTime = 100;
  d.events.Events = [{EventID:1,EventName:'DragonKill',KillerName:'brokenName'},{EventID:3}];
  const lab = collector(async url=>({status:200,data:url.endsWith('allgamedata')?d:
    url.endsWith('playerlist')?d.allPlayers:url.endsWith('eventdata')?d.events:
    url.includes('playerscores?')?{creepScore:123}: {}}));
  const first = await lab.sample();
  assert.deepEqual(first.events.all.gaps,[3]);
  d.events.Events[0].KillerName = p.riotId;
  const next = await lab.sample();
  assert.equal(next.differences.length,10);
  assert.equal(next.events.events.changes.length,1);
  assert.ok(next.players[next.events.events.changes[0].killer]);
  assert.equal(lab.report.cs.score.nonMultiplesOfTen,10);
  assert.doesNotMatch(JSON.stringify([first,next,lab.report]),/privateName|privateToken|brokenName/);
  d.gameData.gameTime = 20;
  assert.equal((await lab.sample()).segment,2);
});
test('lab tolerates disconnected client',async()=>{
  const lab = collector(async()=>({status:'offline'}));
  assert.equal((await lab.sample()).time,null);
  assert.equal(lab.report.online,0);
});

test('lab v2 compares local schemas, protects strings, tracks field changes and future events',async()=>{
  const doc={paths:{'/liveclientdata/allgamedata':{get:{responses:{200:{content:{'application/json':{
    schema:{$ref:'#/components/schemas/Game'}}}}}}}},components:{schemas:{Game:{properties:{expected:{},gameData:{}}}}}};
  const payload={gameData:{gameTime:20},allPlayers:[{riotId:'privatePlayer',scores:{kills:2}}],
    events:{Events:[{EventID:1,EventTime:40,EventName:'ChampionKill'}]},candidate:'privateValue'};
  const lab=collector(async url=>({status:200,data:url.includes('swagger')?doc:
    url.endsWith('allgamedata')?payload:url.endsWith('activeplayername')?'privatePlayer':{}}));
  const first=await lab.sample();
  assert.equal(first.audit.all.future,1);
  assert.equal(first.audit.all.ChampionKill,0);
  assert.equal(lab.report.audit.mismatches,1);
  payload.candidate='changedValue';
  payload.newValue=null;
  const next=await lab.sample();
  assert.ok(next.fieldChanges.all.added.includes('newValue'));
  const g=lab.report.structure.all;
  assert.equal(g.fields.candidate.changes,1);
  assert.ok(g.undeclared.includes('candidate'));
  assert.deepEqual(g.unobserved,['expected']);
  assert.doesNotMatch(JSON.stringify([first,next,lab.report]),/privatePlayer|privateValue|changedValue/);
});
