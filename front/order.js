import {button, facts, field, form, input, node, select, title} from './dom.js';

function plan(detail, send) {
  const stations = detail.stationOptions.map(item => ({
    ...item,
    title: `${item.title} · ${item.ok ? item.active ? '可排程，当前忙' : item.id : item.reason}`,
  }));
  const lots = detail.lotOptions.map(item => ({
    ...item, name: `${item.name} · 可用 ${item.available} / 所需 ${item.quantity}`,
  }));
  return form('确认备料', values => send('plan', values), [
    field('工位', select('stationId', stations)),
    field('材料批', select('lotId', lots)),
  ], !stations.some(item => item.ok) || !lots.some(item => item.ok));
}

function start(detail, send) {
  return node('div', {},
    !detail.start.ok && node('p', {class: 'warning'}, detail.start.reason),
    form('开始试制', values => send('start', values), [
      field('操作员', input('operator', {maxlength: 40})),
    ], !detail.start.ok));
}

function conclude(send) {
  return form('记录试制结果', values => send('conclude', values), [
    field('试制结果', select('outcome', [
      {id: 'made', name: '完工待终检'},
      {id: 'failed', name: '试制失败'},
    ])),
    field('试制说明', input('note', {maxlength: 200, required: false})),
  ]);
}

function inspect(detail, send) {
  return form('提交终检', ({inspector, note, ...values}) => send('inspect', {
    inspector,
    note,
    criteria: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value === 'yes'])),
  }), [
    field('检验员', input('inspector', {maxlength: 40})),
    ...detail.checks.map(check => field(check, select(check, [
      {id: 'yes', name: '合格'}, {id: 'no', name: '不合格'},
    ]))),
    field('检验说明', input('note', {maxlength: 200, required: false})),
  ]);
}

function sealFacts(attempt) {
  const record = attempt?.seals?.at(-1);
  if (!record) return null;
  return facts([
    ['封箱单号', record.number], ['封箱人', record.sealer],
    ['封箱说明', record.note], ['封箱状态', record.status],
  ]);
}

export function workOrder(detail, send, openTrace, openTransfers) {
  const {id, title: name, status, actions, attempt} = detail;
  const submit = (action, values) => send(action, {orderId: id, ...values});
  const phasePanel = [
    actions.includes('plan') && plan(detail, submit),
    actions.includes('start') && start(detail, submit),
    actions.includes('conclude') && conclude(submit),
    actions.includes('inspect') && inspect(detail, submit),
    actions.includes('seal') && button('去交接页办理出库封箱',
      () => openTransfers(id), {class: 'primary'}),
    actions.includes('handoff') && button('去交接页核验签收',
      () => openTransfers(id), {class: 'primary'}),
    actions.includes('withdraw') && node('p', {class: 'muted'},
      '封箱单在交接页由出库岗撤回，保管岗核验签收或拆封退检。'),
  ];
  const recent = attempt && facts([
    ['最近试次', attempt.id],
    ['工位', attempt.stationId],
    ['材料批', attempt.material.lotId],
    ['用料量', attempt.material.quantity],
    ['试制说明', attempt.outcome?.note],
    ['检验说明', attempt.inspection?.note],
  ]);
  const seal = attempt && sealFacts(attempt);
  const cancellation = actions.includes('cancel') && node('details', {},
    node('summary', {}, '撤单办理'),
    form('确认撤单', values => submit('cancel', values), [
      field('撤单原因', input('reason', {maxlength: 120})),
    ]));
  return node('article', {class: 'card'},
    title(name, `${id} · ${status}`), facts([
      ['小组', detail.team], ['工艺', detail.method], ['件数', detail.pieces],
    ]),
    recent, seal, phasePanel, cancellation, button('查看该单追溯', () => openTrace(id)));
}
