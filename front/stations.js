import {field, form, input, node, title} from './dom.js';

export function manageStations(data, send) {
  return node('section', {class: 'card'},
    title('工位管理', '暂停时不能开新工，已开工试次仍能办理结果。'),
    data.stations.map(station => node('article', {class: 'subcard'},
      node('h3', {}, station.title),
      node('p', {}, `${station.id} · ${station.enabled ? '开放' : '暂停'} · ${station.active ?? '空闲'}`),
      form(station.enabled ? `暂停 ${station.id}` : `恢复 ${station.id}`, values => send('station', {
        ...values, enabled: !station.enabled, stationId: station.id,
      }), [field('变更原因', input('reason', {maxlength: 100}))]))));
}
