import assert from 'node:assert/strict';
import {firstScreen} from './startup.js';

const info = (page, name) => page.getByRole('heading', {name, exact: true});
const button = (page, name) => page.getByRole('button', {name, exact: true});

async function form(page, fields, label) {
  for (const [name, value] of Object.entries(fields)) {
    const control = page.getByLabel(name, {exact: true});
    if (typeof value === 'string') await control.fill(value);
    else await control.selectOption(value.option);
  }
  await button(page, label).click();
}

async function waitState(page, status) {
  await page.locator('.workspace .panel-heading').getByText(new RegExp(status)).waitFor();
}

async function get(page, pathname) {
  const response = await page.request.get(pathname);
  assert.ok(response.ok(), `查询 ${pathname} 返回 ${response.status()}`);
  return response.json();
}

async function create(page, title = '压力测量外壳', team = '桥接组') {
  const summary = page.getByText('新建试制单', {exact: true});
  if (!await page.getByLabel('样机名称', {exact: true}).isVisible()) await summary.click();
  await form(page, {样机名称: title, 小组: team, 试制工艺: {option: 'milling'}, 样机件数: '2'}, '提交工单');
  await waitState(page, '待备料');
}

async function plan(page, station, lot) {
  await form(page, {工位: {option: station}, 材料批: {option: lot}}, '确认备料');
}

async function finish(page, value, note) {
  await form(page, {试制结果: {option: value}, 试制说明: note}, '记录试制结果');
}

async function inspect(page, inspector) {
  await form(page, {检验员: inspector, 尺寸: {option: 'yes'}, 边缘: {option: 'yes'}}, '提交终检');
}

async function sealOnHandoff(page, title, sealer, number, note) {
  const card = page.locator('.subcard').filter({has: info(page, title)});
  await card.getByLabel('封箱人', {exact: true}).fill(sealer);
  await card.getByLabel('封箱单号', {exact: true}).fill(number);
  await card.getByLabel('存放交接说明', {exact: true}).fill(note);
  await card.getByRole('button', {name: '出库封箱', exact: true}).click();
  await page.getByText('已封箱待签', {exact: true}).first().waitFor();
}

async function sign(page, title, fields) {
  const card = page.locator('.subcard').filter({has: info(page, title)});
  for (const [name, value] of Object.entries(fields)) {
    await card.getByLabel(name, {exact: true}).fill(value);
  }
  await card.getByRole('button', {name: '核验签收', exact: true}).click();
}

async function pauseAndResume(page) {
  await button(page, '工位管理').click();
  await info(page, '工位管理').waitFor();
  const station = page.locator('.subcard').filter({has: info(page, '精细试制台')});
  await station.getByLabel('变更原因').fill('换班检查');
  await button(page, '暂停 M-01').click();
  await button(page, '恢复 M-01').waitFor();
  await button(page, '工单办理').click();
  await waitState(page, '已备料');
  assert.equal(await button(page, '开始试制').isDisabled(), true);
  await page.getByText('工位暂停接单', {exact: true}).waitFor();
  await button(page, '工位管理').click();
  await station.getByLabel('变更原因').fill('检查完成');
  await button(page, '恢复 M-01').click();
  await button(page, '暂停 M-01').waitFor();
  await button(page, '工单办理').click();
  await waitState(page, '已备料');
}

async function reserveWithLostReceipt(page) {
  let succeeded = false;
  const pattern = '**/api/actions/plan';
  const interrupt = async route => {
    const reply = await route.fetch();
    assert.equal(reply.status(), 201);
    succeeded = true;
    await route.abort('connectionreset');
  };
  await page.route(pattern, interrupt, {times: 1});
  await plan(page, 'M-01', 'B-21');
  await page.getByRole('status').filter({hasText: /未收到确认/u}).waitFor();
  assert.equal(succeeded, true, '原备料实际已经提交');
  await page.unroute(pattern, interrupt);
  await button(page, '重试原操作').click();
  await page.getByRole('status').filter({hasText: /已找回原操作回执/u}).waitFor();
  await waitState(page, '已备料');
  const state = await get(page, '/api/stock');
  assert.equal(state.revision, 2);
  assert.equal(state.lots.find(lot => lot.id === 'B-21').reserved, 4);
}

async function downloadCsv(page, revision, orderId = 'S-001') {
  const download = page.waitForEvent('download');
  await page.getByRole('link', {name: '下载此版 CSV'}).click();
  const file = await download;
  assert.equal(file.suggestedFilename(), `${orderId}-r${revision}.csv`);
  const stream = await file.createReadStream();
  let content = '';
  stream.setEncoding('utf8');
  for await (const chunk of stream) content += chunk;
  return content;
}

async function tolerateLostSign(page) {
  await page.getByRole('status').filter({hasText: /未收到确认/u}).waitFor();
}

async function reopenHandoffs(page, revision) {
  await button(page, '交接清单').click();
  await info(page, '样机交接').waitFor();
  await page.getByText('工单台版次 ' + revision, {exact: true}).waitFor();
}

async function choose(page, title) {
  await page.locator('.order').filter({hasText: title}).click();
}

async function confirmFrozenSelection(page, csv, orderId, revision) {
  const advanced = await page.request.post('/api/actions/station', {
    headers: {'x-operation-id': 'late_shift_update'},
    data: {revision, stationId: 'P-01', enabled: false, reason: '下班交接'},
  });
  assert.equal(advanced.status(), 201);
  await button(page, '刷新工作台').click();
  await page.getByText('工单台版次 ' + (revision + 1), {exact: true}).waitFor();
  const switchRevision = button(page, '切换到最新版次');
  await switchRevision.waitFor();
  await page.getByText('当前查看版次 ' + revision, {exact: true}).waitFor();
  assert.equal(await downloadCsv(page, revision), csv);
  await switchRevision.click();
  await page.getByText('当前查看版次 ' + (revision + 1), {exact: true}).waitFor();
  const newCsv = await downloadCsv(page, revision + 1);
  assert.equal(newCsv.replaceAll(`"${revision + 1}","${orderId}"`, `"${revision}","${orderId}"`), csv);
}

export async function journey(page, host, capture) {
  await firstScreen(page, host, capture);
  await create(page);
  await capture('first_order');
  await reserveWithLostReceipt(page);
  await pauseAndResume(page);
  await form(page, {操作员: '台班一'}, '开始试制');
  await waitState(page, '试制中');
  await finish(page, 'failed', '夹具定位不稳');
  await waitState(page, '待复做');
  await capture('common_work_completed');

  await button(page, '查看该单追溯').click();
  await info(page, '压力测量外壳 · 追溯').waitFor();
  const early = await downloadCsv(page, 6);
  assert.match(early, /"B-21","4","consumed","failed"/u);
  await capture('first_trace');

  await button(page, '工单办理').click();
  await waitState(page, '待复做');
  await plan(page, 'M-02', 'B-22');
  await waitState(page, '已备料');
  await form(page, {操作员: '台班二'}, '开始试制');
  await waitState(page, '试制中');
  await finish(page, 'made', '样机已提交终检');
  await waitState(page, '待终检');
  await inspect(page, '核验一');
  await waitState(page, '待交接');

  const accepted = await get(page, '/api/orders/S-001');
  assert.equal(accepted.phase, 'accepted');
  const blocked = await page.request.post('/api/actions/handoff', {
    headers: {'x-operation-id': 'skip_seal_1'},
    data: {revision: accepted.revision, orderId: 'S-001', recipient: '保管员',
      location: '样机柜', receipt: 'G-15'},
  });
  assert.equal(blocked.status(), 409, '保管岗不得越过封箱直接签收');
  assert.equal((await blocked.json()).error, 'phase_conflict');

  await button(page, '去交接页办理出库封箱').click();
  await info(page, '样机交接').waitFor();
  await sealOnHandoff(page, '压力测量外壳', '出库岗甲', 'F-101', '样机柜上层，晚班封箱');
  await capture('first_handoff');

  let withdrew = false;
  const withdrawDuringSign = async route => {
    if (!withdrew) {
      withdrew = true;
      const board = await get(page, '/api/board');
      const withdrawn = await page.request.post('/api/actions/withdraw', {
        headers: {'x-operation-id': 'withdraw_case_c'},
        data: {revision: board.revision, orderId: 'S-001', reason: '课题组临时改期'},
      });
      assert.equal(withdrawn.status(), 201);
    }
    await route.abort('connectionreset');
  };
  await page.route('**/api/actions/handoff', withdrawDuringSign, {times: 1});
  await sign(page, '压力测量外壳', {接收人: '保管员', 接收地点: '样机柜', 签收编号: 'G-16'});
  await tolerateLostSign(page);
  await page.unroute('**/api/actions/handoff', withdrawDuringSign);

  await page.goto(host);
  await page.getByText('工单台版次 12', {exact: true}).waitFor();
  await reopenHandoffs(page, 12);
  await page.getByText(/该封箱单已被出库岗撤回，原签收未生效/u).waitFor();
  assert.equal(await page.getByText(/签收编号与已有记录不一致/u).count(), 0);
  const afterWithdraw = await get(page, '/api/orders/S-001');
  assert.equal(afterWithdraw.phase, 'accepted');

  await button(page, '工单办理').click();
  await choose(page, '压力测量外壳');
  await waitState(page, '待交接');
  await button(page, '去交接页办理出库封箱').click();
  await info(page, '样机交接').waitFor();
  await sealOnHandoff(page, '压力测量外壳', '出库岗乙', 'F-102', '课题组确认后重封，样机柜上层');

  const neverSent = async route => route.abort('connectionreset');
  await page.route('**/api/actions/handoff', neverSent, {times: 1});
  await sign(page, '压力测量外壳', {接收人: '保管员', 接收地点: '样机柜', 签收编号: 'G-17'});
  await tolerateLostSign(page);
  await page.unroute('**/api/actions/handoff', neverSent);

  await page.goto(host);
  await page.getByText('工单台版次 13', {exact: true}).waitFor();
  await reopenHandoffs(page, 13);
  await page.getByText(/原请求未送达，封箱仍然有效/u).waitFor();
  await button(page, '继续完成该笔签收').click();
  await page.getByText('签收已经生效。', {exact: true}).waitFor();
  await page.getByText('G-17', {exact: true}).waitFor();
  const delivered = await get(page, '/api/orders/S-001/trace');
  assert.equal(delivered.order.phase, 'delivered');
  assert.equal(delivered.attempts.at(-1).handoff.seal, 'F-102');
  assert.equal(delivered.attempts.at(-1).handoff.receipt, 'G-17');

  await button(page, '材料台账').click();
  await info(page, '材料台账').waitFor();
  await page.getByRole('row', {name: /板材 B-21/u}).waitFor();
  await capture('first_materials');
  const {lots} = await get(page, '/api/stock');
  assert.deepEqual(lots.slice(0, 2).map(lot => [lot.id, lot.consumed, lot.reserved, lot.available]),
    [['B-21', 4, 0, 14], ['B-22', 4, 0, 4]]);

  await button(page, '工单办理').click();
  await waitState(page, '已交接');
  await button(page, '查看该单追溯').click();
  await info(page, '压力测量外壳 · 追溯').waitFor();
  const final = await downloadCsv(page, 14);
  assert.match(final,
    /"B-22","4","consumed","delivered","核验一","F-102","signed","F-101:withdrawn; F-102:signed","G-17","保管员"/u);
  assert.match(final, /"F-101:withdrawn; F-102:signed"/u);
  const prior = await get(page, '/api/orders/S-001/trace?revision=6');
  assert.equal(prior.order.phase, 'failed');
  assert.equal(prior.attempts.length, 1);
  assert.equal(delivered.attempts.length, 2);
  assert.equal(delivered.consumption, 8);
  await confirmFrozenSelection(page, final, 'S-001', 14);
  await capture('final_trace');

  await button(page, '交接清单').click();
  await info(page, '样机交接').waitFor();
  await capture('panel_return_handoff');
  await button(page, '工单办理').click();
  await waitState(page, '已交接');
  await button(page, '查看该单追溯').click();
  await info(page, '压力测量外壳 · 追溯').waitFor();
  await capture('panel_return_trace');

  await button(page, '工单办理').click();
  await create(page, '导轨支架', '桥接组');
  await plan(page, 'M-01', 'B-21');
  await waitState(page, '已备料');
  await form(page, {操作员: '台班三'}, '开始试制');
  await waitState(page, '试制中');
  await finish(page, 'made', '待终检');
  await waitState(page, '待终检');
  await inspect(page, '核验二');
  await waitState(page, '待交接');
  await button(page, '去交接页办理出库封箱').click();
  await info(page, '样机交接').waitFor();
  await sealOnHandoff(page, '导轨支架', '出库岗丙', 'F-201', '样机柜下层');
  const beforeRetrial = await get(page, '/api/orders/S-002/trace');
  assert.equal(beforeRetrial.attempts[0].inspection.passed, true);

  const second = page.locator('.subcard').filter({has: info(page, '导轨支架')});
  await second.getByText('拆封退检', {exact: true}).click();
  await second.getByLabel('退检原因', {exact: true}).fill('封箱外壳受潮磕碰');
  await second.getByRole('button', {name: '确认拆封退检', exact: true}).click();
  await page.waitForFunction(() => !document.body.innerText.includes('拆封退检'));
  const retrial = await get(page, '/api/orders/S-002/trace');
  assert.equal(retrial.order.phase, 'checking');
  assert.equal(retrial.attempts[0].inspection, null);
  assert.equal(retrial.attempts[0].seals.at(-1).status, 'voided');
  assert.equal(retrial.attempts[0].material.status, 'consumed');
  assert.equal(retrial.consumption, 4);
  await capture('retrial_state');

  await button(page, '工单办理').click();
  await choose(page, '导轨支架');
  await waitState(page, '待终检');
  await inspect(page, '核验三');
  await waitState(page, '待交接');
  await button(page, '去交接页办理出库封箱').click();
  await info(page, '样机交接').waitFor();
  await sealOnHandoff(page, '导轨支架', '出库岗丁', 'F-202', '重检后封箱，样机柜下层');
  await capture('retrial_handoff');

  let committed = false;
  const lostReply = async route => {
    const reply = await route.fetch();
    assert.equal(reply.status(), 201);
    committed = true;
    await route.abort('connectionreset');
  };
  await page.route('**/api/actions/handoff', lostReply, {times: 1});
  await sign(page, '导轨支架', {接收人: '保管员', 接收地点: '样机柜', 签收编号: 'G-201'});
  await tolerateLostSign(page);
  assert.equal(committed, true);
  await page.unroute('**/api/actions/handoff', lostReply);

  await page.goto(host);
  const reopened = await get(page, '/api/board');
  await page.getByText('工单台版次 ' + reopened.revision, {exact: true}).waitFor();
  await reopenHandoffs(page, reopened.revision);
  await page.getByText(/原签收其实已成功入账/u).waitFor();
  await page.getByText('签收编号').locator('..').getByText('G-201', {exact: true}).first().waitFor();
  assert.equal(await page.getByText(/签收编号与已有记录不一致/u).count(), 0);
  await capture('lost_reply_recovered');

  await button(page, '工单办理').click();
  await choose(page, '导轨支架');
  await waitState(page, '已交接');
  await button(page, '查看该单追溯').click();
  await info(page, '导轨支架 · 追溯').waitFor();
  const secondCsv = await downloadCsv(page, reopened.revision, 'S-002');
  assert.match(secondCsv, /"G-201","保管员"/u);
  assert.match(secondCsv, /"F-201:voided; F-202:signed"/u);
  const secondReport = await get(page, '/api/orders/S-002/trace');
  assert.equal(secondReport.order.phase, 'delivered');
  assert.equal(secondReport.attempts[0].material.quantity, 4);
  assert.equal(secondReport.consumption, 4);
  await capture('final_state');

  const latest = (await get(page, '/api/board')).revision;
  const ledger = [];
  for (let revision = 0; revision <= latest; revision++) {
    const snapshot = await get(page, '/api/board?revision=' + revision);
    const transfersAt = await get(page, '/api/transfers?revision=' + revision);
    const exports = {};
    for (const orderId of ['S-001', 'S-002']) {
      const csv = await page.request.get(
        `/api/orders/${orderId}/trace.csv?revision=${revision}`);
      exports[orderId] = [csv.status(), csv.ok() ? await csv.text() : null];
    }
    ledger.push({
      revision,
      counts: snapshot.counts,
      orders: snapshot.orders.map(order => [order.id, order.phase, order.status]),
      seals: transfersAt.items.map(item => [item.id, item.phase, item.seal?.number ?? null,
        item.seal?.status ?? null, item.handoff?.receipt ?? null]),
      exports,
    });
  }
  return {early, final, prior, report: delivered, lots, secondCsv, second: secondReport, ledger};
}
