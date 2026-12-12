const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createStore } = require('../src/series');
const { consolePage } = require('../src/pages/console');
const { bpBroadcastPage } = require('../src/pages/bp-broadcast');
const { hudBroadcastPage } = require('../src/pages/hud-broadcast');

function run(html, name, context) {
  const start = html.indexOf('function ' + name + '(');
  const end = html.indexOf('\n}', start);
  const close = html.indexOf('\n  }', start);
  const stop = name === 'renderPips' ? close + 4 : end + 2;
  return vm.runInNewContext(html.slice(start, stop) + '\n' + name + '()', context);
}

test('next game shows the actual winner on both broadcast pages, including a lower-kill victory', () => {
  const store = createStore({ filePath: null });
  store.start({ bestOf: 3 });
  const config = { series: { bestOf: 5, records: { blue: 2, red: 0 } } };
  for (const winSide of ['red', 'blue']) {
    const postGame = { winSide, teams: { blue: { kills: 30 }, red: { kills: 12 } } };
    const result = run(consolePage(), 'currentGameResult', { latestState: { postGame } });
    assert.equal(result.winner, winSide);
    store.recordGame(result);
    const state = { series: store.snapshot(store.nextGame()) };
    for (const page of [bpBroadcastPage, hudBroadcastPage]) {
      const nodes = {};
      function byId(id) {
        return nodes[id] ||= {
          set innerHTML(html) { this.slots = Array.from(html.matchAll(/<(?:span|i)\b[^>]*>/g), m => /\bwon\b/.test(m[0])); },
          querySelectorAll() { return this.slots.map((_, i) => ({ classList: { toggle: (_, on) => this.slots[i] = on } })); }
        };
      }
      run(page(), 'renderPips', { state, config, cfg: () => config, byId, num: Number, demoSeries: null });
      assert.equal(Object.keys(nodes).length, 2);
      for (const [id, node] of Object.entries(nodes)) {
        assert.deepEqual(node.slots, [id.endsWith('red') || winSide === 'blue', false]);
      }
    }
  }
});
