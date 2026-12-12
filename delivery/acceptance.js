import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {once} from 'node:events';
import {resolve} from 'node:path';
import {chromium} from 'playwright-core';
import {openLedger} from '../ledger/store.js';
import {workshopServer} from '../ledger/http.js';
import {loadManifest} from './build.js';
import {journey} from './journey.js';
import {budget, cpuRate, handset, meter, network} from './measure.js';

async function compare(browser, variant, manifest) {
  let elapsedTicks = 0;
  const ledger = openLedger(':memory:', () => new Date(Date.UTC(2026, 11, 11, 2, 0, elapsedTicks++)));
  const server = workshopServer(ledger, resolve('dist', variant));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({...handset, baseURL: host});
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    const stats = await meter(context, page, manifest.chunks);
    const result = await journey(page, host, stage => stats.capture(stage));
    const measured = await stats.finish();
    return {variant, result, ...measured};
  } finally {
    await context.close();
    const stopped = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await stopped;
    ledger.close();
  }
}

function names(checkpoint) {
  return checkpoint.js.map(entry => entry.feature).sort();
}

const quietStages = ['final_trace', 'panel_return_handoff', 'panel_return_trace',
  'lost_reply_recovered', 'final_state'];

function assertSplit(single, split) {
  const byStage = result => Object.fromEntries(result.stages.map(stage => [stage.stage, stage]));
  const singleStages = byStage(single);
  const splitStages = byStage(split);
  const {first_board: fullStart} = singleStages;
  const {first_board: splitStart} = splitStages;
  assert.deepEqual(names(fullStart), ['entry.js']);
  assert.deepEqual(names(splitStart), ['entry.js']);
  assert.ok(splitStart.jsBodyBytes <= budget.firstScreenJsBodyBytes,
    '拆包首屏累计传输 JS 正文不得超过 16800 字节');
  assert.ok(splitStart.jsWireBytes >= splitStart.jsBodyBytes, '首屏须采集到真实传输字节');
  assert.ok(splitStart.jsBodyBytes < fullStart.jsBodyBytes * (1 - budget.firstScreenSplitReduction),
    '拆包首屏解码后脚本须比整包至少轻 18%');
  assert.ok(splitStart.jsWireBytes < fullStart.jsWireBytes, '首屏传输字节应减少');
  const orderStage = splitStages.first_order;
  const cumulativeWire = splitStart.jsWireBytes + orderStage.jsWireBytes;
  assert.ok(splitStart.jsBodyBytes + orderStage.jsBodyBytes <= budget.firstScreenJsBodyBytes,
    '入口加工单主面板累计 JS 正文不得超过 16800 字节');
  assert.ok(cumulativeWire <= budget.firstScreenJsBodyBytes,
    '入口加工单主面板累计传输 JS 不得超过 16800 字节，实测 ' + cumulativeWire);
  assert.ok(splitStart.jsBodyBytes + orderStage.jsBodyBytes <
    fullStart.jsBodyBytes * (1 - budget.firstScreenSplitReduction),
  '主面板可交互后拆包 JS 仍须比整包至少轻 18%');
  assert.ok(splitStart.js.every(entry => entry.feature === 'entry.js'), '首屏只应加载入口');
  for (const name of quietStages) {
    assert.equal(singleStages[name].js.length, 0, '整包不应再加载模块');
    assert.equal(splitStages[name].js.length, 0, name + ' 不应重复加载模块');
  }
  assert.ok(names(splitStages.common_work_completed).includes('stations.js'),
    '工位管理代码到打开工位管理时才加载');
  assert.ok(names(splitStages.first_order).includes('order.js'), '工单办理代码到选中工单时才加载');
  assert.ok(names(splitStages.first_trace).includes('trace.js'), '追溯代码到打开追溯时才加载');
  assert.ok(names(splitStages.first_handoff).includes('handoffs.js'), '交接代码到打开交接时才加载');
  assert.ok(names(splitStages.first_materials).includes('materials.js'), '材料代码到打开材料时才加载');
  const loaded = Object.keys(singleStages).length;
  assert.ok(loaded >= 13, '验收须覆盖双岗交接的全部阶段');
  const all = [...Object.values(singleStages), ...Object.values(splitStages)];
  assert.ok(all.every(checkpoint => checkpoint.unexpectedLayoutShift <= budget.layoutShift),
    '累计非输入引起的布局偏移不得超过 0.02');
}

function assertConsistent(single, split) {
  const stages = result => result.stages.map(stage => stage.stage);
  assert.deepEqual(stages(split), stages(single), '两套构建的验收阶段应一致');
  assert.deepEqual(split.result.report, single.result.report);
  assert.deepEqual(split.result.prior, single.result.prior);
  assert.deepEqual(split.result.second, single.result.second);
  assert.deepEqual(split.result.lots, single.result.lots);
  for (const key of ['early', 'final', 'secondCsv']) {
    assert.equal(split.result[key], single.result[key], '两套构建的 ' + key + ' 导出应一致');
  }
  assert.equal(split.result.ledger.length, single.result.ledger.length, '两套构建的台账版次数量应一致');
  assert.ok(split.result.ledger.length > 20, '须逐版核对台账演进');
  split.result.ledger.forEach((snapshot, index) => {
    assert.deepEqual(snapshot, single.result.ledger[index], '第 ' + snapshot.revision + ' 版台账演进不同');
  });
  assert.deepEqual(split.result, single.result, '整包和拆包办理及同版导出结果不同');
}

const manifest = await loadManifest();
const executablePath = process.env.WORKSHOP_CHROMIUM ?? chromium.executablePath();
assert.ok(existsSync(executablePath), '预装 Chromium 不存在');
const browser = await chromium.launch({executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage']});
try {
  const results = [];
  for (const variant of ['single', 'split']) {
    results.push(await compare(browser, variant, manifest[variant]));
  }
  const [single, split] = results;
  assertConsistent(split, single);
  assertSplit(single, split);
  const {report, prior, lots, second} = split.result;
  console.log(JSON.stringify({
    browser: browser.version(),
    viewport: handset.viewport,
    network,
    cpuRate,
    budget,
    measured: results.map(({variant, stages, executed}) => ({variant, stages, executed})),
    business: {
      order: report.order.id, phase: report.order.phase, revision: report.revision,
      attempts: report.attempts.map(item => ({id: item.id, status: item.status,
        lot: item.material.lotId, seal: item.seals?.at(-1)?.status})),
      historic: {revision: prior.revision, phase: prior.order.phase},
      retrial: {order: second.order.id, phase: second.order.phase,
        attempts: second.attempts.map(item => ({status: item.status,
          seal: item.seals?.at(-1)?.status, consumed: item.material.quantity}))},
      materials: lots.slice(0, 2),
    },
  }, null, 2));
} finally {
  await browser.close();
}
