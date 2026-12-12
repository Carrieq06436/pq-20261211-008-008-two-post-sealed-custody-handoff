import assert from 'node:assert/strict';
import test from 'node:test';
import {checkFloor} from '../ledger/consistency.js';
import {detail} from '../ledger/views.js';
import {approved, reserved, state} from './support.js';

test('发布台账前反查实物预留与试次、工位与活动试次的一一对应', t => {
  const app = state(t);
  const orderId = reserved(app);
  const snapshot = app.read();
  assert.doesNotThrow(() => checkFloor(snapshot));
  const lot = snapshot.lots['B-21'];
  lot.reserved[orderId + '/1'] -= 1;
  assert.throws(() => checkFloor(snapshot), /预留数量/u);
  lot.reserved[orderId + '/1'] += 1;
  lot.reserved.unowned = 1;
  assert.throws(() => checkFloor(snapshot), /预留条目/u);
  app.next('start', {orderId, operator: '现场操作岗'});
  const running = app.read();
  assert.doesNotThrow(() => checkFloor(running));
  running.stations['M-01'].active = null;
  assert.throws(() => checkFloor(running), /占用不一致/u);
  running.stations['M-01'].active = orderId + '/1';
  running.lots['B-21'].consumed = 5;
  assert.throws(() => checkFloor(running), /实际耗用/u);
});

test('交接记录需要独立有效的终检与一致件数', t => {
  const app = state(t);
  const orderId = approved(app);
  const accepted = app.read();
  assert.doesNotThrow(() => checkFloor(accepted));
  const attempt = accepted.orders[orderId].attempts[0];
  attempt.inspection.passed = false;
  assert.throws(() => checkFloor(accepted), /缺合格终检/u);
  attempt.inspection.passed = true;
  attempt.handoff = {pieces: 2, receipt: 'A-2'};
  assert.throws(() => checkFloor(accepted), /提前交接/u);
  delete attempt.handoff;
  assert.doesNotThrow(() => checkFloor(accepted));
  assert.throws(() => app.next('handoff', {
    orderId, recipient: '样机保管', location: '收件区', receipt: 'A-2',
  }), {code: 'phase_conflict'});
  app.next('seal', {
    orderId, sealer: '出库岗', number: 'F-900', note: '样机柜上层',
  });
  app.next('handoff', {
    orderId, number: 'F-900', recipient: '样机保管', location: '收件区', receipt: 'A-2',
  });
  const delivered = app.read();
  assert.doesNotThrow(() => checkFloor(delivered));
  delivered.orders[orderId].attempts[0].handoff.pieces = 3;
  assert.throws(() => checkFloor(delivered), /签收冲突/u);
});

test('封箱单号在途及已交接均不可复用，撤回后才释放', t => {
  const app = state(t);
  const first = approved(app);
  const second = approved(app, {title: '二号样机'});
  app.next('seal', {orderId: first, sealer: '出库岗', number: 'F-1', note: '柜上'});
  assert.throws(() => app.next('seal', {
    orderId: second, sealer: '出库岗', number: 'F-1', note: '柜下',
  }), {code: 'seal_used'});
  assert.equal(detail(app.read(), second).phase, 'accepted');
  app.next('withdraw', {orderId: first, reason: '课题组改期'});
  const released = app.read();
  assert.doesNotThrow(() => checkFloor(released));
  assert.equal(detail(released, first).phase, 'accepted');
  assert.deepEqual(detail(released, first).actions, ['seal']);
  app.next('seal', {orderId: second, sealer: '出库岗', number: 'F-1', note: '柜下'});
  app.next('handoff', {
    orderId: second, number: 'F-1', recipient: '保管岗', location: '样机柜', receipt: 'R-1',
  });
  assert.throws(() => app.next('seal', {
    orderId: first, sealer: '出库岗', number: 'F-1', note: '柜上',
  }), {code: 'seal_used'});
  app.next('seal', {orderId: first, sealer: '出库岗', number: 'F-2', note: '柜上'});
  assert.doesNotThrow(() => checkFloor(app.read()));
});
