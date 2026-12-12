import {notice, requireRule, text} from './rules.js';

const openSeal = attempt =>
  [...(attempt.seals ?? [])].reverse().find(record => record.status === 'active') ?? null;

const latestSeal = attempt => attempt.seals?.at(-1) ?? null;

function sealInUse(state, number) {
  return Object.values(state.orders).some(order =>
    order.attempts.some(attempt => attempt.seals?.some(record =>
      record.number === number && ['active', 'signed'].includes(record.status))));
}

function receiptInUse(state, receipt) {
  return Object.values(state.orders).some(order =>
    order.attempts.some(attempt => attempt.handoff?.receipt === receipt));
}

export function certify(order, attempt, input, method, at) {
  const inspector = text(input.inspector, '检验员', 40);
  const criteria = input.criteria;
  requireRule(criteria && !Array.isArray(criteria) && typeof criteria === 'object',
    'invalid_input', '请填写终检结果');
  requireRule(Object.keys(criteria).length === method.checks.length &&
    method.checks.every(key => Object.hasOwn(criteria, key) && typeof criteria[key] === 'boolean'),
    'invalid_input', '终检项目不齐全或格式无效');
  const passed = method.checks.every(key => criteria[key]);
  const note = passed && !input.note ? '' : text(input.note, '检验说明', 200);
  attempt.inspection = {
    at,
    inspector,
    checks: method.checks.map(label => ({label, passed: criteria[label]})),
    passed,
    note,
  };
  attempt.status = passed ? 'accepted' : 'rejected';
  order.phase = passed ? 'accepted' : 'failed';
  notice(order, passed ? 'accepted' : 'rejected', at, {attemptId: attempt.id, inspector, note});
}

export function seal(state, order, attempt, input, at) {
  const sealer = text(input.sealer, '封箱人', 40);
  const number = text(input.number, '封箱单号', 40);
  const note = text(input.note, '存放交接说明', 120);
  requireRule(attempt.inspection?.passed === true && !attempt.handoff,
    'seal_blocked', '该样机缺少可封箱的合格终检单', 409);
  requireRule(!openSeal(attempt), 'already_sealed', '该样机已经封箱，请勿重复出库', 409);
  requireRule(!sealInUse(state, number), 'seal_used', '封箱单号已用于在途或已交接记录', 409);
  attempt.seals = attempt.seals ?? [];
  attempt.seals.push({number, sealer, note, at, status: 'active'});
  attempt.status = 'sealed';
  order.phase = 'sealed';
  notice(order, 'sealed', at, {attemptId: attempt.id, seal: number, sealer, note});
}

export function withdrawSeal(order, attempt, input, at) {
  const record = openSeal(attempt);
  requireRule(record, 'seal_missing', '该样机当前没有可撤回的封箱单', 409);
  const reason = input.reason ? text(input.reason, '撤回原因', 120) : '';
  record.status = 'withdrawn';
  record.withdrawnAt = at;
  record.reason = reason;
  attempt.status = 'accepted';
  order.phase = 'accepted';
  notice(order, 'seal_withdrawn', at, {attemptId: attempt.id, seal: record.number, reason});
}

export function receive(state, order, attempt, input, at) {
  const record = openSeal(attempt);
  requireRule(record, 'seal_missing', '须先由出库岗封箱后才能核验签收', 409);
  requireRule(!input.number || input.number === record.number,
    'seal_mismatch', '签收的封箱单号与在途封箱不一致', 409, {seal: record.number});
  const recipient = text(input.recipient, '接收人', 40);
  const location = text(input.location, '接收地点', 60);
  const receipt = text(input.receipt, '签收编号', 40);
  requireRule(!receiptInUse(state, receipt), 'receipt_used', '签收编号已用于另一笔交接', 409);
  attempt.handoff = {at, recipient, location, receipt, pieces: order.pieces, seal: record.number};
  record.status = 'signed';
  record.signedAt = at;
  attempt.status = 'delivered';
  order.phase = 'delivered';
  notice(order, 'delivered', at, {
    attemptId: attempt.id, recipient, location, receipt, seal: record.number,
  });
}

export function returnInspection(order, attempt, input, at) {
  const record = openSeal(attempt);
  requireRule(record, 'seal_missing', '该样机当前没有可拆封的封箱单', 409);
  const reason = text(input.reason, '退检原因', 120);
  record.status = 'voided';
  record.voidedAt = at;
  record.reason = reason;
  attempt.inspectionVoids = attempt.inspectionVoids ?? [];
  attempt.inspectionVoids.push({at, reason, seal: record.number, inspection: attempt.inspection});
  attempt.inspection = null;
  attempt.status = 'checking';
  order.phase = 'checking';
  notice(order, 'returned_inspection', at, {
    attemptId: attempt.id, seal: record.number, reason,
  });
}

export function handoffLookup(state, sealNumber, receipt) {
  const seal = text(sealNumber, '封箱单号', 40);
  const code = text(receipt, '签收编号', 40);
  let signed = null;
  let active = null;
  let closed = null;
  for (const order of Object.values(state.orders)) {
    for (const attempt of order.attempts) {
      for (const record of attempt.seals ?? []) {
        if (record.number !== seal) continue;
        const found = {order, attempt, record};
        if (record.status === 'signed') signed ??= found;
        else if (record.status === 'active') active ??= found;
        else closed ??= found;
      }
    }
  }
  if (signed) {
    const recorded = signed.attempt.handoff?.receipt ?? null;
    if (recorded !== code) {
      return {
        state: 'receipt_conflict', blocked: true, orderId: signed.order.id,
        attemptId: signed.attempt.id, seal, receipt: recorded,
      };
    }
    return {
      state: 'delivered',
      blocked: false,
      orderId: signed.order.id,
      attemptId: signed.attempt.id,
      receipt: recorded,
      handoff: signed.attempt.handoff ?? null,
      seal: seal,
      matchesReceipt: true,
    };
  }
  if (active) {
    if (receiptInUse(state, code)) {
      return {
        state: 'receipt_conflict', blocked: true, orderId: active.order.id,
        attemptId: active.attempt.id, seal,
      };
    }
    return {
      state: 'sealed', blocked: false, orderId: active.order.id,
      attemptId: active.attempt.id, seal, canSign: true,
    };
  }
  if (closed) {
    return {
      state: closed.record.status === 'voided' ? 'voided' : 'withdrawn',
      blocked: true,
      orderId: closed.order.id,
      attemptId: closed.attempt.id,
      seal,
      phase: closed.order.phase,
      reason: closed.record.reason ?? '',
    };
  }
  return {state: 'missing', blocked: true, seal};
}

export function dispatches(state) {
  return Object.values(state.orders).flatMap(order => {
    const attempt = order.attempts.at(-1);
    if (!attempt || !['accepted', 'sealed', 'delivered'].includes(order.phase)) return [];
    return [{
      id: order.id,
      title: order.title,
      pieces: order.pieces,
      phase: order.phase,
      attemptId: attempt.id,
      inspector: attempt.inspection?.inspector ?? null,
      acceptedAt: attempt.inspection?.at ?? null,
      seal: latestSeal(attempt),
      handoff: attempt.handoff ?? null,
    }];
  });
}
