import assert from 'node:assert/strict';
import test from 'node:test';
import {board, detail, handoffStatus, stock, trace, transfers} from '../ledger/views.js';
import {checkFloor} from '../ledger/consistency.js';
import {approved, state} from './support.js';

const sealOf = (context, orderId, number = 'F-' + orderId.slice(2), note = '样机柜上层') =>
  context.next('seal', {orderId, sealer: '出库岗', number, note});

test('终检合格只是待交接，出库封箱后才进入待签且保管岗不得越级签收', t => {
  const app = state(t);
  const orderId = approved(app);
  const accepted = app.read();
  assert.equal(detail(accepted, orderId).phase, 'accepted');
  assert.deepEqual(detail(accepted, orderId).actions, ['seal']);
  assert.throws(() => app.next('handoff', {
    orderId, recipient: '保管岗', location: '样机柜', receipt: 'R-1',
  }), {code: 'phase_conflict'});
  assert.throws(() => app.next('handoff', {
    orderId, number: 'F-1', recipient: '保管岗', location: '样机柜', receipt: 'R-1',
  }), {code: 'phase_conflict'});
  assert.equal(app.read().orders[orderId].attempts[0].handoff, undefined);
  assert.throws(() => app.next('seal', {
    orderId, sealer: ' ', number: 'F-1', note: '样机柜上层',
  }), {code: 'invalid_input'});
  sealOf(app, orderId, 'F-1', '样机柜上层，晚班封箱');
  const sealed = app.read();
  assert.equal(detail(sealed, orderId).phase, 'sealed');
  assert.deepEqual(detail(sealed, orderId).actions, ['handoff', 'withdraw', 'retrial']);
  const record = sealed.orders[orderId].attempts[0].seals[0];
  assert.deepEqual([record.number, record.sealer, record.note, record.status],
    ['F-1', '出库岗', '样机柜上层，晚班封箱', 'active']);
  assert.equal(board(sealed).counts.sealed, 1);
  assert.equal(transfers(sealed).items[0].phase, 'sealed');
  assert.equal(transfers(sealed).items[0].seal.number, 'F-1');
  assert.doesNotThrow(() => checkFloor(sealed));
  assert.throws(() => app.next('seal', {
    orderId, sealer: '出库岗', number: 'F-2', note: '重复封箱',
  }), {code: 'phase_conflict'});
  assert.throws(() => app.next('handoff', {
    orderId, number: 'F-2', recipient: '保管岗', location: '样机柜', receipt: 'R-1',
  }), {code: 'seal_mismatch'});
  app.next('handoff', {
    orderId, number: 'F-1', recipient: '保管岗', location: '样机柜', receipt: 'R-1',
  });
  const delivered = app.read();
  assert.equal(detail(delivered, orderId).phase, 'delivered');
  assert.equal(delivered.orders[orderId].attempts[0].handoff.seal, 'F-1');
  assert.equal(delivered.orders[orderId].attempts[0].seals[0].status, 'signed');
  assert.doesNotThrow(() => checkFloor(delivered));
  assert.match(trace(delivered, orderId).events.map(event => event.kind).join(','),
    /accepted,sealed,delivered/u);
});

test('撤回封箱释放封箱态并退回待交接，且不留下签收痕迹', t => {
  const app = state(t);
  const orderId = approved(app);
  sealOf(app, orderId, 'F-9');
  app.next('withdraw', {orderId, reason: '课题组临时改期'});
  const withdrawn = app.read();
  const attempt = withdrawn.orders[orderId].attempts[0];
  assert.equal(withdrawn.orders[orderId].phase, 'accepted');
  assert.equal(attempt.status, 'accepted');
  assert.equal(attempt.seals[0].status, 'withdrawn');
  assert.equal(attempt.seals[0].reason, '课题组临时改期');
  assert.equal(attempt.handoff, undefined);
  assert.doesNotThrow(() => checkFloor(withdrawn));
  assert.equal(handoffStatus(withdrawn, 'F-9', 'R-1').state, 'withdrawn');
  assert.equal(handoffStatus(withdrawn, 'F-9', 'R-1').blocked, true);
  assert.match(trace(withdrawn, orderId).events.at(-1).kind, /seal_withdrawn/u);
});

test('拆封退检作废封箱并让终检结论失效，重检不过转待复做且耗料不变', t => {
  const app = state(t);
  const orderId = approved(app);
  const before = trace(app.read(), orderId);
  assert.equal(before.attempts[0].inspection.passed, true);
  sealOf(app, orderId, 'F-3');
  const material = app.read().lots['B-21'].consumed;
  app.next('retrial', {orderId, reason: '封箱外壳受潮磕碰'});
  const returned = app.read();
  const attempt = returned.orders[orderId].attempts[0];
  assert.equal(detail(returned, orderId).phase, 'checking');
  assert.deepEqual(detail(returned, orderId).actions, ['inspect']);
  assert.equal(attempt.inspection, null);
  assert.equal(attempt.seals[0].status, 'voided');
  assert.equal(attempt.inspectionVoids.length, 1);
  assert.equal(attempt.inspectionVoids[0].inspection.passed, true);
  assert.equal(attempt.inspectionVoids[0].seal, 'F-3');
  assert.equal(stock(returned).lots[0].consumed, material);
  assert.equal(trace(returned, orderId).consumption, material);
  assert.doesNotThrow(() => checkFloor(returned));
  assert.equal(handoffStatus(returned, 'F-3', 'R-1').state, 'voided');
  assert.equal(handoffStatus(returned, 'F-3', 'R-1').blocked, true);
  assert.throws(() => app.next('inspect', {
    orderId, inspector: '复核员', criteria: {尺寸: true}, note: '漏检一项',
  }), {code: 'invalid_input'});
  app.next('inspect', {
    orderId, inspector: '复核员', criteria: {尺寸: false, 边缘: true}, note: '复检仍不合格',
  });
  const failed = app.read();
  assert.equal(detail(failed, orderId).phase, 'failed');
  assert.equal(failed.lots['B-21'].consumed, material);
  assert.equal(stock(failed).lots[0].available, 18 - material);
  assert.doesNotThrow(() => checkFloor(failed));
  app.next('plan', {orderId, stationId: 'M-02', lotId: 'B-22'});
  assert.equal(stock(app.read()).lots[1].reserved, 4);
});

test('重检合格可重新封箱，历史封箱与退检痕迹都保留在追溯里', t => {
  const app = state(t);
  const orderId = approved(app);
  sealOf(app, orderId, 'F-4');
  app.next('retrial', {orderId, reason: '包装破损'});
  app.next('inspect', {orderId, inspector: '复核员', criteria: {尺寸: true, 边缘: true}});
  assert.equal(detail(app.read(), orderId).phase, 'accepted');
  sealOf(app, orderId, 'F-5');
  app.next('handoff', {
    orderId, number: 'F-5', recipient: '保管岗', location: '样机柜', receipt: 'R-5',
  });
  const final = app.read();
  const attempt = final.orders[orderId].attempts[0];
  assert.deepEqual(attempt.seals.map(record => [record.number, record.status]),
    [['F-4', 'voided'], ['F-5', 'signed']]);
  assert.equal(attempt.inspectionVoids[0].reason, '包装破损');
  assert.equal(attempt.inspection.inspector, '复核员');
  assert.equal(trace(final, orderId).events.filter(event => event.kind === 'returned_inspection').length, 1);
  assert.doesNotThrow(() => checkFloor(final));
});

test('跨刷新核对区分已签收、可续签、已撤回与已退检，签收编号冲突不误报', t => {
  const app = state(t);
  const first = approved(app);
  const second = approved(app, {title: '备用样机'});
  sealOf(app, first, 'F-11');
  const open = app.read();
  assert.deepEqual(handoffStatus(open, 'F-11', 'R-11'), {
    revision: open.revision, state: 'sealed', blocked: false, orderId: first,
    attemptId: first + '/1', seal: 'F-11', canSign: true,
  });
  app.next('handoff', {
    orderId: first, number: 'F-11', recipient: '保管岗', location: '样机柜', receipt: 'R-11',
  });
  const signed = app.read();
  const receipt = handoffStatus(signed, 'F-11', 'R-11');
  assert.equal(receipt.state, 'delivered');
  assert.equal(receipt.blocked, false);
  assert.equal(receipt.handoff.receipt, 'R-11');
  assert.equal(receipt.handoff.recipient, '保管岗');
  assert.equal(handoffStatus(signed, 'F-11', 'R-99').state, 'receipt_conflict');
  sealOf(app, second, 'F-12');
  assert.equal(handoffStatus(app.read(), 'F-12', 'R-11').state, 'receipt_conflict');
  assert.equal(handoffStatus(app.read(), 'F-12', 'R-12').state, 'sealed');
  app.next('withdraw', {orderId: second, reason: '样机改期'});
  assert.equal(handoffStatus(app.read(), 'F-12', 'R-12').state, 'withdrawn');
  assert.equal(handoffStatus(app.read(), 'F-404', 'R-12').state, 'missing');
  assert.throws(() => handoffStatus(app.read(), ' ', 'R-12'), {code: 'invalid_input'});
  assert.doesNotThrow(() => checkFloor(app.read()));
});
