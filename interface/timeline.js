import { actions, button, captionName, el, label, marked, note, timecode, version } from './controls.js';

function segmentLabel(segment) {
  return segment.label ? segment.id + ' · ' + segment.label : segment.id;
}

function rowFor(caption, chosen, context, state) {
  const take = caption.segment;
  const key = captionName(caption);
  const check = el('input', { type: 'checkbox', 'aria-label': '选择 ' + key });
  check.checked = chosen.get(key)?.rev === caption.rev;
  check.disabled = state.locked;
  check.addEventListener('change', () => {
    if (check.checked) {
      chosen.set(key, {
        id: caption.id, rev: caption.rev, ...(take === undefined ? {} : { segment: take }),
      });
    } else chosen.delete(key);
    state.onChange();
  });
  const history = el('div', { class: 'caption-history' });
  const toggle = button('版本 ' + key, async () => {
    if (history.childElementCount) {
      history.replaceChildren();
      return;
    }
    toggle.disabled = true;
    try {
      const query = take === undefined ? '' : '?segment=' + encodeURIComponent(take);
      const records = await context.request('/api/programs/' + state.program + '/captions/' + caption.id + query);
      if (!context.active() || !history.isConnected) return;
      history.replaceChildren(el('h3', {}, '已接收版本'), records.map(marked));
      if (records.length > 1) {
        const { attachComparison } = await import('./compare-view.js');
        if (context.active() && history.isConnected) {
          await attachComparison(context, state.program, caption.id, take, records, history);
        }
      }
    } catch (error) {
      if (context.active()) history.replaceChildren(note(error.message, 'alert'));
    } finally {
      toggle.disabled = false;
    }
  });
  const neighbors = el('div', {});
  const showNeighbors = button('上下文 ' + key, async () => {
    if (neighbors.childElementCount) {
      neighbors.replaceChildren();
      return;
    }
    showNeighbors.disabled = true;
    try {
      const { showContext } = await import('./compare-view.js');
      if (context.active()) await showContext(context, state.program, caption, neighbors);
    } catch (error) {
      if (context.active()) neighbors.replaceChildren(note(error.message, 'alert'));
    } finally {
      showNeighbors.disabled = false;
    }
  });
  return el('li', { class: 'caption-row' }, marked(caption),
    actions(label('纳入证据', check), toggle, showNeighbors), history, neighbors);
}

export async function buildTimeline(context, record, update, canEdit) {
  const chosen = new Map(record.evidence.map(item => [captionName(item), {
    id: item.id, rev: item.rev, ...(item.segment === undefined ? {} : { segment: item.segment }),
  }]));
  const root = el('section', { class: 'timeline', 'aria-label': '转录时间线' });
  const list = el('ol', { class: 'captions' });
  const status = el('div', { role: 'status' });
  const more = button('显示后续片段', nextPage);
  const jump = el('input', { type: 'number', min: 0, max: 86400, step: '0.001', value: 0 });
  const filter = button('定位秒数', () => fill(null));
  const segmentFilter = el('select', { 'aria-label': '定位分段' }, el('option', { value: '' }, '全部分段'));
  const selected = el('div', { class: 'chosen' });
  let next = null;
  let from = 0;
  let epoch = 0;

  function showSelected() {
    selected.replaceChildren(el('span', {}, '选中 ' + chosen.size + ' 项'), ...[...chosen.entries()].map(([key, item]) =>
      button('移除 ' + key + ' ' + version(item.rev), () => {
        chosen.delete(key);
        for (const checkbox of list.querySelectorAll('[type=checkbox]')) {
          if (checkbox.getAttribute('aria-label') === '选择 ' + key) checkbox.checked = false;
        }
        changed();
      })));
    if (!canEdit) {
      for (const control of selected.querySelectorAll('button')) control.disabled = true;
    }
  }

  function changed() {
    showSelected();
    update([...chosen.values()]);
  }

  function syncSegments(segments) {
    const known = [...segmentFilter.querySelectorAll('option')].map(option => option.value).filter(Boolean);
    for (const segment of segments) {
      if (known.includes(segment.id)) continue;
      segmentFilter.append(el('option', { value: segment.id }, segmentLabel(segment)));
    }
  }

  async function fill(after, requested = Number(jump.value) * 1000) {
    const own = ++epoch;
    more.disabled = true;
    filter.disabled = true;
    segmentFilter.disabled = true;
    try {
      const query = new URLSearchParams({ from: String(Math.round(requested)), limit: '12' });
      if (after) query.set('after', after);
      if (segmentFilter.value) query.set('segment', segmentFilter.value);
      const result = await context.request('/api/programs/' + record.program + '/captions?' + query);
      if (!context.active() || own !== epoch) return;
      syncSegments(result.segments);
      const items = result.items.map(item => rowFor(item, chosen, context,
        { program: record.program, onChange: changed, locked: !canEdit }));
      if (after) list.append(...items);
      else list.replaceChildren(...items);
      status.textContent = result.count
        ? '从 ' + timecode(requested) + ' 起找到 ' + result.count + ' 条片段' +
          ' · ' + result.segments.map(segmentLabel).join('、')
        : '该位置以后没有片段';
      from = requested;
      next = result.next;
      more.hidden = !next;
    } catch (error) {
      if (context.active() && own === epoch) status.replaceChildren(note(error.message, 'alert'));
    } finally {
      if (own === epoch) {
        more.disabled = false;
        filter.disabled = false;
        segmentFilter.disabled = false;
      }
    }
  }

  function nextPage() {
    if (next) return fill(next, from);
  }

  segmentFilter.addEventListener('change', () => { epoch++; fill(null, 0); });
  showSelected();
  root.append(el('h2', {}, '转录时间线'),
    actions(label('起点（秒）', jump), filter, label('分段', segmentFilter)), status, selected, list, more);
  await fill(null, 0);
  return root;
}
