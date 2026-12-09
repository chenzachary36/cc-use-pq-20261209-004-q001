import { absent, defaultSegment, identify, programOf, segmentId, segmentOf } from '../intake/contracts.js';
import { currentCaption } from '../intake/captions.js';

function samePosition(left, right) {
  return left.start === right.start && left.end === right.end;
}

function locate(state, program, id, segment) {
  return state.captions[program].find(item => item.id === id && segmentOf(item) === segment);
}

function markerMatches(marker, id, segment) {
  if (marker.id !== id) return false;
  return segmentOf({ segment: marker.segment }) === segment;
}

export function compareVersions(state, program, id, left, right, segment = defaultSegment) {
  programOf(program);
  const take = segmentId(segment);
  const record = locate(state, program, identify(id, '片段编号'), take);
  const original = record?.versions.find(item => item.rev === left);
  const edited = record?.versions.find(item => item.rev === right);
  if (!original || !edited) throw absent('caption-version', '指定的转录版本未收到');
  const impacts = state.cases.filter(item => item.program === program)
    .map(item => ({
      id: item.id,
      phase: item.phase,
      currentPin: item.evidence.find(marker => markerMatches(marker, id, take))?.rev ?? null,
      records: item.decisions.flatMap(decision =>
        decision.evidence.some(marker => markerMatches(marker, id, take)) ? [decision.caseRev] : []),
    }))
    .filter(item => item.currentPin !== null || item.records.length > 0);
  return {
    segment: take,
    original,
    edited,
    positionChanged: !samePosition(original, edited),
    textChanged: original.text !== edited.text,
    impacts,
  };
}

function neighbor(sorted, position, distance) {
  const item = sorted[position + distance];
  if (!item) return null;
  return {
    id: item.id, rev: item.rev, start: item.start, end: item.end, text: item.text,
    ...(segmentOf(item) === defaultSegment ? {} : { segment: segmentOf(item) }),
  };
}

export function contextFor(state, program, id, rev, segment = defaultSegment) {
  programOf(program);
  const take = segmentId(segment);
  const items = state.captions[program].filter(item => segmentOf(item) === take);
  const anchor = items.find(item => item.id === id)?.versions.find(entry => entry.rev === rev);
  if (!anchor) throw absent('caption-version', '找不到用于定位的转录版本');
  const neighbors = items.filter(item => item.id !== id).map(item => item.versions.at(-1))
    .concat(anchor).sort((left, right) =>
      left.start - right.start || left.end - right.end || left.id.localeCompare(right.id));
  const position = neighbors.findIndex(item => item.id === id);
  const preceding = neighbor(neighbors, position, -1);
  const following = neighbor(neighbors, position, 1);
  return {
    segment: take,
    anchor: { ...anchor, ...(take === defaultSegment ? {} : { segment: take }) },
    preceding,
    following,
    overlapsEarlier: Boolean(preceding && preceding.end > anchor.start),
    overlapsLater: Boolean(following && anchor.end > following.start),
    contextSource: 'current',
  };
}

export function staleMarkers(state, record) {
  return record.evidence.flatMap(marker => {
    const take = segmentOf({ segment: marker.segment });
    const current = currentCaption(state, record.program, marker.id, take);
    if (current.rev === marker.rev) return [];
    return [{
      id: marker.id, ...(take === defaultSegment ? {} : { segment: take }),
      pinned: marker.rev, current: current.rev,
    }];
  });
}
