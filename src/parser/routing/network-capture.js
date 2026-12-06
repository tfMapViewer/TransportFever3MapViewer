import { LaneWriter, edgeKey, nodeKey, shapeWords, shapePoint } from '../../shared/network-facts.ts';
import { FREE_MODES as freeModes, LAND_MODES as landTransportModes, ROAD_MODES } from '../../shared/route-data.ts';
import { readStations } from './stations.js';
import { readRunways } from './strips.js';
import { vehiclePaths } from './vehicle-paths.js';

const invalidCandidate = Symbol('invalid network table');
const shapeBytes = shapeWords.map((n) => 4 * n);

function readSignals(objects, { version, tables, idSlots, counts, ents, edgeAt, size, U, B }) {
  const recordBytes = version === 568 ? 25 : 29;
  const ids = [...objects].filter((id) => ents.live(id));
  if (!ids.length) return;
  const candidates = ents.types(ids[0]).filter((type) => ids.every((id) => ents.get(id, type) !== undefined));
  candidates.sort((a, b) => counts.get(a) - counts.get(b));
  const type = candidates[0];
  if (type === undefined) return;
  const owners = idSlots(type);
  for (const [start, n] of tables(type, 4)) {
    let p = start;
    const rules = [];
    for (let slot = 0; slot < n; slot++) {
      const count = U(p);
      p += 4;
      if (count > (size - p) / recordBytes) break;
      let valid = true;
      for (let j = 0; j < count; j++) {
        if (p + recordBytes > size) {
          valid = false;
          break;
        }
        // Later formats append a length-prefixed event name, sometimes "horn".
        const nameBytes = version === 568 ? 0 : U(p + 25);
        if (nameBytes > size - p - recordBytes) {
          valid = false;
          break;
        }
        if (owners.has(slot)) {
          const edge = edgeAt(U(p), U(p + 4)),
            direction = B(p + 8),
            kind = U(p + 9);
          if (!edge || direction > 1 || kind > 2) {
            valid = false;
            break;
          }
          rules.push([edge, direction, kind]);
        }
        p += recordBytes + nameBytes;
      }
      if (!valid) break;
      if (slot === n - 1) {
        return rules.map(([edge, direction, kind]) => [
          edgeKey(edge.entity, edge.index),
          direction,
          kind,
        ]);
      }
    }
  }
}

export function collectNetwork(lines, ctx) {
  const { tables, idSlots, ents, names, size, U, F, B, version, streetPairs, railSignals, counts, lineType } =
    ctx;
  const { groups = new Map(), terminals = new Map(), catchments = new Map(), cargoCapable = new Map() } = readStations(lines, ctx) || {};
  const wantedNodes = new Set([...terminals.values()].flat());
  const slots = idSlots(3),
    networks = new Map();
  let writer = new LaneWriter(),
    positions = new Map(),
    streets = [];
  const shape = (kind, p) => Array.from({ length: shapeWords[kind] }, (_, i) => F(p + 4 * i));
  function getLane(entity, index, p) {
    const kind = U(p + 16),
      tail = p + 20 + shapeBytes[kind];
    return {
      entity,
      index,
      kind,
      pos: p + 20,
      from: nodeKey(U(p), U(p + 4)),
      to: nodeKey(U(p + 8), U(p + 12)),
      shape: shape(kind, p + 20),
      modes: U(tail + 24),
      len: F(tail + 16),
      limit: F(tail + 28),
      curve: F(tail + 32),
      forwardOnly: !!B(tail + 43),
      opposite: -1,
      reverse: false,
    };
  }
  for (const [start, n] of tables(3, 12)) {
    let p = start;
    try {
      for (let i = 0; i < n; i++) {
        const count = U(p + 4),
          entity = slots.get(i),
          offsets = [];
        p += 8;
        if (count > 65536 || count > (size - p) / 89) throw invalidCandidate;
        for (let j = 0; j < count; j++) {
          const kind = U(p + 16),
            tail = p + 20 + shapeBytes[kind];
          if (
            kind > 3 ||
            tail + 53 > size ||
            U(p + 4) >= 65536 ||
            U(p + 12) >= 65536 ||
            !Number.isFinite(F(tail + 16)) ||
            F(tail + 16) < 0 ||
            B(tail + 43) > 1
          )
            throw invalidCandidate;
          offsets.push(p);
          p = tail + 53;
        }
        const oppositeCount = U(p);
        if (oppositeCount > (size - p - 4) / 4) throw invalidCandidate;
        if (entity !== undefined) {
          networks.set(entity, offsets);
          const ends = new Set();
          for (let j = 0; j < count; j++) {
            const offset = offsets[j],
              kind = U(offset + 16),
              modes = U(offset + 20 + shapeBytes[kind] + 24);
            const from = nodeKey(U(offset), U(offset + 4)),
              to = nodeKey(U(offset + 8), U(offset + 12));
            if (!(modes & (landTransportModes | freeModes)) && !wantedNodes.has(from) && !wantedNodes.has(to))
              continue;
            const lane = getLane(entity, j, offset);
            for (const [t, node] of [
              [0, from],
              [1, to],
            ])
              if (wantedNodes.has(node)) {
                const xy = shapePoint(kind, lane.shape, t);
                if (xy.every(Number.isFinite)) {
                  positions.set(node, xy);
                  wantedNodes.delete(node);
                }
              }
            if (!(modes & (landTransportModes | freeModes))) continue;
            if (j < oppositeCount) {
              const pair = U(p + 4 + j * 4);
              if (pair < count) lane.opposite = pair;
            }
            writer.write(lane);
            if (modes & ROAD_MODES && Number.isFinite(lane.len / Math.min(lane.limit, lane.curve))) {
              for (const owner of [U(offset), U(offset + 8)]) if (owner !== entity) ends.add(owner);
            }
          }
          if (ends.size === 2 && streetPairs.has([...ends].sort((a, b) => a - b).join('/')))
            streets.push(entity);
        }
        p += 4 + 4 * oppositeCount;
      }
      break;
    } catch (error) {
      if (error !== invalidCandidate) throw error;
      networks.clear();
      positions.clear();
      streets = [];
      writer = new LaneWriter();
      for (const nodes of terminals.values()) for (const node of nodes) wantedNodes.add(node);
    }
  }
  function edgeAt(entity, index) {
    const offset = networks.get(entity)?.[index];
    if (offset !== undefined) return getLane(entity, index, offset);
  }
  if (slots.size && !networks.size) return null;
  const signals =
    readSignals(railSignals, { version, tables, idSlots, counts, ents, edgeAt, size, U, B }) || [];
  const types = new Set([names.type + 20]);
  for (const id of terminals.keys()) for (const t of ents.types(id)) if (t > 15) types.add(t);
  const strips = readRunways(
    [...types].filter((t) => counts.has(t)),
    { tables, idSlots, U, size, edgeAt }
  ).map((s) => [s.owner, s.role, s.node, s.edges.map((e) => edgeKey(e.entity, e.index))]);
  const saved = lines.length
    ? vehiclePaths(lines, {
        version,
        rows: tables,
        idSlots,
        ents,
        counts,
        lineType,
        edgeAt,
        size,
        U,
        F,
        B,
        shapeBytes,
      })
    : [];
  const extra = new Set();
  const journeys = saved.map(({ line, dest, freeSpace, edges }) => [
    line.id,
    dest,
    freeSpace,
    edges.map((e) => {
      if (e.entity === undefined) return [e.kind, e.len, Number(e.reverse), ...shape(e.kind, e.pos)];
      const key = edgeKey(e.entity, e.index);
      if (!(e.modes & (landTransportModes | freeModes)) && !extra.has(key)) {
        writer.write(edgeAt(e.entity, e.index));
        extra.add(key);
      }
      return e.reverse ? -key : key;
    }),
  ]);
  const groupIds = new Set(groups.keys());
  const lineGroupIds = new Set();
  for (const line of lines) for (const stop of line.stops) {
    groupIds.add(stop.id);
    lineGroupIds.add(stop.id);
  }
  const boxes = groupIds.size ? ctx.centers(groupIds) : null;
  if (ctx.onStationCatchments && groups.size) {
    const captured = [];
    for (const [groupId, members] of groups) {
      const circles = [];
      let sawCargoTrue = false, sawCargoUnknown = false;
      for (const stationId of members) {
        const list = catchments.get(stationId);
        if (list?.length) circles.push(...list);
        const cap = cargoCapable.get(stationId);
        if (cap === true) sawCargoTrue = true;
        else if (cap !== false) sawCargoUnknown = true;
      }
      const acceptsCargo = sawCargoTrue ? true : (!sawCargoUnknown && members.length > 0 ? false : undefined);
      let pos = boxes?.get(groupId);
      if (!pos && !circles.length) {
        for (const stationId of members) {
          const nodes = terminals.get(stationId);
          if (!nodes) continue;
          for (const node of nodes) {
            const p = positions.get(node);
            if (p) { pos = [p[0], p[1]]; break; }
          }
          if (pos) break;
        }
      }
      if (!members.length) continue;
      if (!circles.length && !pos) continue;
      captured.push({
        groupId,
        name: names.of(groupId) || '',
        pos,
        circles,
        ...(acceptsCargo !== undefined && { acceptsCargo }),
      });
    }
    if (captured.length) ctx.onStationCatchments(captured);
  }
  const labels = [...groupIds].map((id) => [id, names.of(id) || '', ...(boxes?.get(id) || [])]);
  for (const line of lines)
    for (const stop of line.stops) {
      const box = boxes?.get(stop.id);
      if (box) [stop.x, stop.y] = box;
      const node = terminals.get(groups.get(stop.id)?.[stop.station])?.[stop.terminal];
      if (positions.has(node)) stop.platform = positions.get(node);
    }
  return {
    v: 1,
    lanes: writer.finish(),
    labels,
    groups: [...groups],
    terminals: [...terminals],
    positions: [...positions].map(([n, p]) => [n, ...p]),
    streets,
    signals,
    strips,
    lines,
    journeys,
  };
}
