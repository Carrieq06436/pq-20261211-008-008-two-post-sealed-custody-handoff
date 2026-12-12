import {atRevision, json, RequestError} from './api.js';
import {button, facts, field, form, input, node, title} from './dom.js';

const pendingKey = 'workshop.handoff.pending';
const sealStates = {active: '待签收', withdrawn: '已撤回', voided: '已拆封退检', signed: '已签收'};
const messages = {
  delivered: '原签收其实已成功入账，以下为已生效回执，无需再次签收。',
  sealed: '原请求未送达，封箱仍然有效，可以继续完成这笔签收。',
  withdrawn: '该封箱单已被出库岗撤回，原签收未生效，请勿错签。',
  voided: '该封箱单已拆封退检，原签收未生效，样机须重新终检。',
  receipt_conflict: '签收编号与已有记录不一致，请核对箱面标签与签收单。',
  missing: '找不到该封箱单号，请核对箱面标签。',
};

function loadPending() {
  try {
    return JSON.parse(localStorage.getItem(pendingKey) ?? 'null');
  } catch {
    return null;
  }
}

function savePending(value) {
  try {
    if (value) localStorage.setItem(pendingKey, JSON.stringify(value));
    else localStorage.removeItem(pendingKey);
  } catch {
    // 终端禁用存储时仍可用手工核对入口。
  }
}

function lookup(values) {
  return json('/api/handoff?' + new URLSearchParams({
    number: values.number, receipt: values.receipt,
  }));
}

function describe(status) {
  const block = node('div', {class: status.blocked ? 'warning' : ''});
  block.append(node('p', {}, messages[status.state] ?? '请核对签收状态'));
  if (status.handoff) {
    block.append(facts([
      ['封箱单号', status.seal], ['签收编号', status.handoff.receipt],
      ['接收人', status.handoff.recipient], ['接收地点', status.handoff.location],
    ]));
  } else if (status.orderId) {
    block.append(facts([
      ['封箱单号', status.seal], ['工单', status.orderId], ['状态说明', status.reason],
    ]));
  }
  return block;
}

function checkCard(initial, {onContinue, onResolved} = {}) {
  const output = node('div', {class: 'sync-result', role: 'status', 'aria-live': 'polite'});
  const run = async values => {
    output.replaceChildren(node('p', {class: 'muted'}, '正在核对签收状态…'));
    try {
      const status = await lookup(values);
      output.replaceChildren(describe(status));
      if (status.state === 'sealed' && onContinue) {
        output.append(button('继续完成该笔签收', () => onContinue(status)));
      }
      await onResolved?.(status);
    } catch (error) {
      output.replaceChildren(node('p', {class: 'warning'}, error.message));
    }
  };
  const card = node('article', {class: 'subcard sync'},
    node('h3', {}, '核对签收'),
    node('p', {class: 'muted'},
      '刷新、断线或换终端后，凭同一封箱单号与签收编号核对，已入账签收不会误报编号冲突。'),
    form('核对签收状态', run, [
      field('封箱单号', input('number', {maxlength: 40, value: initial?.number ?? ''})),
      field('签收编号', input('receipt', {maxlength: 40, value: initial?.receipt ?? ''})),
    ]),
    output);
  if (initial) void run(initial);
  return card;
}

function pendingCard(stored, sign) {
  const output = node('div', {class: 'sync-result', role: 'status', 'aria-live': 'polite'});
  const resend = async values => {
    output.replaceChildren(node('p', {class: 'muted'}, '正在重新提交原签收…'));
    try {
      const receipt = await sign({...values, revision: stored.revision}, stored.operationId);
      savePending(null);
      output.replaceChildren(node('p', {}, receipt.replayed
        ? '已找回原签收回执，签收已经生效。' : '签收已经生效。'), facts([
        ['封箱单号', stored.number], ['签收编号', stored.receipt],
        ['接收人', stored.recipient], ['接收地点', stored.location],
      ]));
    } catch (error) {
      if (error instanceof RequestError) {
        output.replaceChildren(node('p', {class: 'warning'}, error.message));
        if (error.code !== 'operation_conflict') savePending(null);
        return;
      }
      output.replaceChildren(node('p', {class: 'warning'},
        '仍未收到确认，封箱单号与签收编号已保留，可稍后再试或重新核对。'));
    }
  };
  return node('article', {class: 'subcard sync'},
    node('h3', {}, '上次签收尚未确认'),
    node('p', {class: 'muted'}, `封箱单 ${stored.number} · 签收编号 ${stored.receipt}。`),
    output,
    button('重试原签收', () => resend(stored)),
    checkCard(stored, {
      onContinue: status => resend({...stored, orderId: status.orderId}),
      onResolved: async status => {
        if (status.state !== 'sealed') savePending(null);
      },
    }));
}

function signCard(item, sign) {
  const output = node('div', {class: 'sync-result', role: 'status', 'aria-live': 'polite'});
  return node('div', {},
    form('核验签收', async values => {
      const operationId = crypto.randomUUID();
      const attempt = {
        orderId: item.id, number: item.seal.number,
        recipient: values.recipient, location: values.location, receipt: values.receipt,
      };
      savePending({...attempt, operationId, revision: item.revision});
      output.replaceChildren(node('p', {class: 'muted'}, '正在提交签收…'));
      try {
        const receipt = await sign(attempt, operationId);
        savePending(null);
        output.replaceChildren(node('p', {}, receipt.replayed
          ? '已找回原签收回执，签收已经生效。' : '签收已经生效。'), facts([
          ['封箱单号', item.seal.number], ['签收编号', values.receipt],
          ['接收人', values.recipient], ['接收地点', values.location],
        ]));
      } catch (error) {
        if (error instanceof RequestError) {
          savePending(null);
          output.replaceChildren(node('p', {class: 'warning'}, error.message));
          return;
        }
        output.replaceChildren(node('p', {class: 'warning'},
          '未收到确认，已保留封箱单号与签收编号，可重试或核对。'));
      }
    }, [
      field('封箱单号', input('number', {
        maxlength: 40, value: item.seal.number, readonly: true,
      })),
      field('接收人', input('recipient', {maxlength: 40})),
      field('接收地点', input('location', {maxlength: 60})),
      field('签收编号', input('receipt', {maxlength: 40})),
    ]),
    output);
}

function sealForm(item, send) {
  return form('出库封箱', values => send('seal', {orderId: item.id, ...values}), [
    field('封箱人', input('sealer', {maxlength: 40})),
    field('封箱单号', input('number', {maxlength: 40})),
    field('存放交接说明', input('note', {maxlength: 120})),
  ]);
}

function withdrawForm(item, send) {
  return node('details', {},
    node('summary', {}, '出库岗撤回封箱'),
    form('确认撤回封箱', values => send('withdraw', {orderId: item.id, ...values}), [
      field('撤回原因', input('reason', {maxlength: 120, required: false})),
    ]));
}

function retrialForm(item, send) {
  return node('details', {},
    node('summary', {}, '拆封退检'),
    form('确认拆封退检', values => send('retrial', {orderId: item.id, ...values}), [
      field('退检原因', input('reason', {maxlength: 120})),
    ]));
}

function itemCard(item, {sign, send}) {
  const {seal, handoff} = item;
  return node('article', {class: 'subcard'},
    node('h3', {}, item.title),
    facts([
      ['工单', item.id], ['合格试次', item.attemptId], ['检验员', item.inspector ?? '—'],
      ['交接件数', item.pieces], ['交接阶段', sealStates[seal?.status] ?? '待出库封箱'],
    ]),
    seal && facts([
      ['封箱单号', seal.number], ['封箱人', seal.sealer], ['存放交接说明', seal.note],
    ]),
    item.phase === 'accepted' && sealForm(item, send),
    item.phase === 'sealed' && node('div', {},
      signCard(item, sign), withdrawForm(item, send), retrialForm(item, send)),
    handoff && facts([
      ['接收人', handoff.recipient], ['接收地点', handoff.location],
      ['签收编号', handoff.receipt], ['交接时间', handoff.at],
    ]));
}

export async function render({revision, signal, order, send, receipt, openOrder}) {
  const {items} = await atRevision('/api/transfers', revision, signal);
  const ordered = items.toSorted((a, b) => Number(b.id === order) - Number(a.id === order))
    .map(item => ({...item, revision}));
  const stored = loadPending();
  return node('section', {class: 'card'},
    title('样机交接', `版次 ${revision} · 出库岗封箱、保管岗核验签收，分段交接。`),
    stored && pendingCard(stored, receipt),
    items.length ? ordered.map(item => itemCard(item, {sign: receipt, send}))
      : node('p', {class: 'empty'}, '暂无通过终检的样机'),
    order && openOrder && button('返回该单办理', () => openOrder(order)));
}
