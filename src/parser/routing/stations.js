const invalidCandidate = Symbol('invalid component table');
// Component IDs depend on the save layout. Only accept a layout after validating
// its group vectors, station records, network references and live line stops.
export function readStations(lines, context) {
  const stops = lines.flatMap(line => line.stops);

  const {names, ents, counts, tables, idSlots, U, size} = context;
  function sharedTypes(ids, preferred) {
    if (!ids.length) return counts.has(preferred) ? [preferred] : [];
    const types = ents.types(ids[0]).filter(type => ids.every(id => ents.get(id,type) !== undefined));
    return types.sort((a,b) => Number(b===preferred) - Number(a===preferred) || counts.get(a)-counts.get(b));
  }
  const ids = [...new Set(stops.map(stop => stop.id))];
  if (ids.some(id => id >= ents.n || !ents.live(id))) return;
  for (const groupType of sharedTypes(ids, names.type + 19)) {
    const bySlot = idSlots(groupType);
    for (const [start, n] of tables(groupType, 4)) {
      const groups = new Map();
      let p = start;
      let i=0;
      for (; i<n && p+4<=size; i++) {
        const count = U(p);
        p += 4;
        if (count>65536 || p+4*count>size) break;
        if (bySlot.has(i)) {
          const members = Array.from({length:count}, (_,j) => U(p+4*j));
          if (members.some(id => id>=ents.n || !ents.live(id))) break;
          groups.set(bySlot.get(i), members);
        }
        p += 4*count;
      }
      if (i!==n || groups.size!==bySlot.size || !ids.every(id=>groups.has(id))) continue;
      const members = [...new Set([...groups.values()].flat())];
      if (!members.length) continue;
      for (const stationType of sharedTypes(members,groupType-3)) {
        const result = readTerminals(stationType,context);
        if (result && (!stops.length || stops.some(s => result.terminals.get(groups.get(s.id)?.[s.station])?.[s.terminal] !== undefined)))
          return {groups, terminals: result.terminals, catchments: result.catchments, cargoCapable: result.cargoCapable};
      }
    }
  }
}

function classifyTerminalCargo(version, flags, sets) {
  if (!sets) return undefined;
  const hasSets = sets.length > 0;
  const setHasCargo = sets.some(s => s.inc.some(c => c !== 'PASSENGERS' && !s.exc.includes(c)));
  const setPassengerOnly = hasSets && sets.every(s => s.inc.length > 0 && s.inc.every(c => c === 'PASSENGERS' || s.exc.includes(c)));
  // The 4-byte [cargoLoad, passengerLoad, cargoUnload, passengerUnload] layout is directly
  // verified on formats 604 and 605. Earlier formats rely only on unambiguous included\excluded sets.
  if (version >= 604) {
    if (!flags || flags.length !== 4 || flags.some(v => v > 1)) return undefined;
    const flagCargo = flags[0] === 1 || flags[2] === 1;
    const flagPass = flags[1] === 1 || flags[3] === 1;
    if (hasSets) {
      if (flagCargo && !setPassengerOnly) return true;
      if (!flagCargo && setPassengerOnly) return false;
      return undefined;
    }
    if (flagCargo) return true;
    if (!flagCargo && flagPass) return false;
    return undefined;
  }
  if (hasSets && setHasCargo) return true;
  return undefined;
}

function readTerminals(stationType, {tables,idSlots,ents,U,F,B,size,version}) {
  const networkType = 3;
  const nodeKey = (entity,index) => entity * 65536 + index;
  const stationsBySlot = idSlots(stationType);
  const terminals = new Map();
  const catchments = new Map();
  const cargoCapable = new Map();
  for (const [start, n] of tables(stationType, 17)) {
    let p = start;
    function vector(stride) {
      if (p + 4 > size) throw invalidCandidate;
      p += 4 + stride * U(p);
      if (p > size) throw invalidCandidate;
    }
    // Never reject a valid station table on unusually long cargo strings: skip by verified length
    // and return null so only this terminal's cargo classification degrades to unknown.
    function readCargoString() {
      if (p + 4 > size) throw invalidCandidate;
      const len = U(p); p += 4;
      if (p + len > size) throw invalidCandidate;
      if (len > 256) {
        p += len;
        return null;
      }
      let s = '';
      for (let c = 0; c < len; c++) s += String.fromCharCode(B(p + c));
      p += len;
      return s;
    }
    try {
      for (let i = 0; i < n; i++) {
        const count = U(p), nodes = []; p += 4;
        if (count > 65536) throw invalidCandidate;
        const liveStation = stationsBySlot.has(i);
        let sawCargoTrue = false, sawCargoUnknown = false;
        for (let j = 0; j < count; j++) {
          const entity = U(p), index = U(p + 4);
          if (index >= 65536 || (liveStation && ents.get(entity, networkType) === undefined)) throw invalidCandidate;
          nodes.push(nodeKey(entity, index)); p += 8;
          vector(8); vector(8); vector(8);
          p += version === 568 ? 4 : 8;
          const b0 = B(p);
          if (b0 > 1) throw invalidCandidate;
          const flagOff = p + 1 + 4 * b0;
          const flags = liveStation && version >= 604 && flagOff + 4 <= size
            ? [B(flagOff), B(flagOff + 1), B(flagOff + 2), B(flagOff + 3)]
            : null;
          p += (version === 568 ? 3 : 5) + 4 * b0;
          const speeds = U(p); p += 4;
          if (speeds > 4096) throw invalidCandidate;
          const sets = liveStation ? [] : null;
          let setsReadable = liveStation;
          for (let k = 0; k < speeds; k++) {
            p += 8;
            // Cargo type set, with included (list=0) and excluded (list=1) counted strings kept separate.
            const inc = setsReadable ? [] : null;
            const exc = setsReadable ? [] : null;
            for (let list = 0; list < 2; list++) {
              const strings = U(p); p += 4;
              if (strings > 4096) throw invalidCandidate;
              for (let s = 0; s < strings; s++) {
                if (setsReadable) {
                  const str = readCargoString();
                  if (str === null) setsReadable = false;
                  else (list === 0 ? inc : exc).push(str);
                } else {
                  vector(1);
                }
              }
            }
            if (setsReadable) sets.push({ inc, exc });
            p += 8;
          }
          p += version === 568 ? 4 : 8;
          if (liveStation) {
            const cap = classifyTerminalCargo(version, flags, setsReadable ? sets : null);
            if (cap === true) sawCargoTrue = true;
            else if (cap === undefined) sawCargoUnknown = true;
          }
        }
        if (liveStation) {
          const stationId = stationsBySlot.get(i);
          terminals.set(stationId, nodes);
          if (sawCargoTrue) cargoCapable.set(stationId, true);
          else if (count > 0 && !sawCargoUnknown) cargoCapable.set(stationId, false);
        }
        if (B(p) > 1) throw invalidCandidate;
        p += 1 + 4 * B(p); // optional station tag
        vector(8); p += 4; // shared pool edges and capacity
        // catchment circles: vec<{ vec3 pos; float radius }> (16 bytes each)
        if (p + 4 > size) throw invalidCandidate;
        const circleCount = U(p); p += 4;
        if (circleCount > 4096 || p + 16 * circleCount > size) throw invalidCandidate;
        if (F && liveStation && circleCount > 0) {
          const circles = [];
          for (let c = 0; c < circleCount; c++) {
            const cx = F(p + 16 * c), cy = F(p + 16 * c + 4), cr = F(p + 16 * c + 12);
            if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cr)) continue;
            if (cr > 0 && cr <= 5000) {
              circles.push([Math.round(cx * 10) / 10, Math.round(cy * 10) / 10, Math.round(cr * 10) / 10]);
            }
          }
          if (circles.length) catchments.set(stationsBySlot.get(i), circles);
        }
        p += 16 * circleCount;
      }
      break;
    } catch (error) {
      if (error !== invalidCandidate) throw error;
      terminals.clear();
      catchments.clear();
      cargoCapable.clear();
    }
  }
  if (terminals.size === stationsBySlot.size) return { terminals, catchments, cargoCapable };
}
