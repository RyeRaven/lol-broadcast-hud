const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {resultBroadcastPage} = require('../src/pages/result-broadcast');

function result(state) {
  const html = resultBroadcastPage();
  const start = html.indexOf("var ROOT = document.getElementById('result-broadcast')");
  const end = html.indexOf('function fetchJson',start);
  const nodes = {};
  const get = id => nodes[id] ||= {dataset:{},style:{},classList:{add(){},remove(){},toggle(){}},innerHTML:''};
  vm.runInNewContext('(function(){'+html.slice(start,end)+';renderAll(input);})();', {
    document:{getElementById:get,body:get('body')},window:{location:{search:''}},URLSearchParams,input:state
  });
  return nodes;
}

test('live result never substitutes demo gold or bans and can show a single observation',()=>{
  const s={mode:'live',postGame:{players:[],winSide:'blue'},gameBans:{blue:[],red:[]}};
  const n=result(s);
  assert.doesNotMatch(n['rs-goldchart'].innerHTML,/rs-gold-clip/);
  assert.match(n['rs-goldchart'].innerHTML,/暂无/);
  assert.doesNotMatch(n['rs-rows'].innerHTML,/champion-icon/);
  assert.equal(result({mode:'live'})['result-broadcast'].dataset.empty,'1');
  assert.match(result({...s,gameBans:{blue:['Jayce']}})['rs-rows'].innerHTML,/champion-icon/);
  const one=result({...s,goldTimeline:[{t:13,blue:12500,red:12000}]});
  assert.match(one['rs-goldchart'].innerHTML,/500/);
  assert.doesNotMatch(one['rs-goldchart'].innerHTML,/rs-gold-clip/);
  assert.match(result({mode:'mock'})['rs-goldchart'].innerHTML,/rs-gold-clip/);
});
