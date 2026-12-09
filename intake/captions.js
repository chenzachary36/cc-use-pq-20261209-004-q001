import {
  absent, batchOf, captionKey, conflict, defaultSegment, identify, invalid, programOf, revision,
  segmentId, segmentOf, segmentTitle, text, windowOf,
} from './contracts.js';

function readCaption(input) {
  const segment = input?.segment === undefined ? defaultSegment : segmentId(input.segment);
  const label = segmentTitle(input?.segmentLabel);
  return {
    id: identify(input?.id, '片段编号'),
    rev: revision(input.rev),
    ...windowOf(input),
    text: text(input.text, '转录内容', 1200),
    ...(segment === defaultSegment ? {} : { segment }),
    ...(label === null ? {} : { segmentLabel: label }),
  };
}

export function captionHistory(state, program, id, segment = null) {
  programOf(program);
  id = identify(id, '片段编号');
  let candidates;
  if (segment === null || segment === undefined) {
    candidates = state.captions[program].filter(item => item.id === id && segmentOf(item) === defaultSegment);
    if (!candidates.length) {
      const named = state.captions[program].filter(item => item.id === id);
      if (named.length > 1) throw invalid('segment', '该片段编号出现在多个分段，请指定分段');
      candidates = named;
    }
  } else {
    const take = segmentId(segment);
    candidates = state.captions[program].filter(item => item.id === id && segmentOf(item) === take);
  }
  const found = candidates[0];
  if (!found) throw absent('caption', '片段不存在');
  return found.versions;
}

export function currentCaption(state, program, id, segment = null) {
  return captionHistory(state, program, id, segment).at(-1);
}

export function programSegments(state, program) {
  programOf(program);
  const entries = state.captions[program];
  const segments = [];
  for (const record of entries) {
    const id = segmentOf(record);
    let segment = segments.find(item => item.id === id);
    if (!segment) {
      segment = { id, label: null, count: 0, start: null, end: null };
      segments.push(segment);
    }
    if (record.segmentLabel && !segment.label) segment.label = record.segmentLabel;
    segment.count++;
    const current = record.versions.at(-1);
    segment.start = segment.start === null ? current.start : Math.min(segment.start, current.start);
    segment.end = segment.end === null ? current.end : Math.max(segment.end, current.end);
  }
  return segments.map((segment, order) => ({ ...segment, order }));
}

function segmentOrder(segments) {
  const index = new Map(segments.map(item => [item.id, item.order]));
  return item => index.get(segmentOf(item)) ?? Number.MAX_SAFE_INTEGER;
}

function newestFirst(segments) {
  const order = segmentOrder(segments);
  return (left, right) => order(left) - order(right) ||
    left.start - right.start || left.end - right.end || left.id.localeCompare(right.id);
}

function keyOf(item, duplicates) {
  const base = item.id;
  if (!duplicates.has(base)) return base;
  return segmentOf(item) + '/' + base;
}

function resolveCursor(rows, after, duplicates) {
  if (after === null || after === undefined) return -1;
  const exact = rows.findIndex(item => keyOf(item, duplicates) === after);
  if (exact >= 0) return exact;
  const named = rows.filter(item => item.id === after);
  if (named.length === 1) return rows.indexOf(named[0]);
  if (named.length > 1) throw absent('cursor', '该片段编号出现在多个分段，请按分段定位');
  return -1;
}

export function listing(state, program, { from = 0, limit = 80, after = null, segment = null } = {}) {
  const segments = programSegments(state, program);
  const wanted = segment === null ? null : segmentId(segment);
  if (wanted !== null && !segments.some(item => item.id === wanted)) throw absent('segment', '分段不存在');
  const rows = state.captions[program]
    .filter(item => wanted === null || segmentOf(item) === wanted)
    .map(item => item.versions.at(-1))
    .filter(item => item.end > from)
    .sort(newestFirst(segments));
  const duplicates = new Set(rows.map(item => item.id).filter((id, index, all) => all.indexOf(id) !== index));
  const index = resolveCursor(rows, after, duplicates);
  if (after !== null && after !== undefined && index < 0) throw absent('cursor', '片段定位点不存在');
  const rest = rows.slice(index + 1);
  const items = rest.slice(0, limit).map(row => ({ ...row }));
  return {
    items,
    next: rest.length > items.length ? keyOf(items.at(-1), duplicates) : null,
    count: rows.length,
    segments,
  };
}

export function acceptCaptions(state, program, input) {
  programOf(program);
  const batch = batchOf(input).map(readCaption);
  const entries = state.captions[program];
  const index = new Map(entries.map(record => [captionKey(segmentOf(record), record.id), record]));
  const changed = [];
  const ignored = [];
  for (const next of batch) {
    const segment = segmentOf(next);
    const key = captionKey(segment, next.id);
    let entry = index.get(key);
    if (!entry) {
      entry = {
        id: next.id, versions: [],
        ...(segment === defaultSegment ? {} : { segment }),
        ...(next.segmentLabel === undefined ? {} : { segmentLabel: next.segmentLabel }),
      };
      entries.push(entry);
      index.set(key, entry);
    } else if (next.segmentLabel !== undefined) {
      entry.segmentLabel = next.segmentLabel;
    }
    const duplicate = entry.versions.find(item => item.rev === next.rev);
    if (duplicate) {
      if (JSON.stringify(duplicate) !== JSON.stringify(next)) {
        throw conflict('caption-version', '同一版转录内容已经收到，不能改写', {
          id: next.id, rev: next.rev, ...(segment === defaultSegment ? {} : { segment }),
        });
      }
      ignored.push({
        id: next.id, rev: next.rev, reason: 'duplicate',
        ...(segment === defaultSegment ? {} : { segment }),
      });
      continue;
    }
    const previous = entry.versions.at(-1);
    if (previous && previous.rev > next.rev) {
      ignored.push({
        id: next.id, rev: next.rev, reason: 'older',
        ...(segment === defaultSegment ? {} : { segment }),
      });
      continue;
    }
    entry.versions.push(next);
    changed.push({
      id: next.id, rev: next.rev, previous: previous?.rev ?? null,
      ...(segment === defaultSegment ? {} : { segment }),
    });
  }
  return { changed, ignored };
}

export function readVersions(state, program, id, segment = null) {
  const rows = captionHistory(state, program, id, segment);
  return rows.slice().reverse();
}
