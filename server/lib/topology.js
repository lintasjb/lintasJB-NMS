/* =============================================================================
 * lintasJB NMS — Topology propagation & FTTH graph orientation
 *
 * Setiap node & kabel mendapat field turunan (tidak menimpa `status` intrinsik):
 *   node.connectivity: 'connected' | 'unconnected' | 'isolated' | 'fault'
 *   node.faultInherited: boolean
 *   node.upstreamFaultSourceId / Type / Name
 *   cable.connectivity: 'connected' | 'unconnected' | 'isolated' | 'fault'
 *   cable.flowDirection: 'forward' | 'reverse' (arah aliran optik sumber → hilir)
 *   cable.upstreamNodeId / cable.downstreamNodeId
 *
 * Aturan:
 *  - Arah topologi dihitung berbasis BFS jarak (depth) dari SOURCE_TYPES aktif
 *    (POP/Router/Server/OLT) dan fallback hierarki tipe perangkat, sehingga
 *    kabel yang digambar terbalik (child → parent) tetap dipahami arahnya.
 *  - Sambungan (splice) berstatus 'issue' pada kabel memutus jalur optik.
 *  - Node PASIF (odp/odc/closure/pop) tidak punya stack sendiri; keterjangkauannya
 *    bergantung pada sumber aktif sehat, kabel utuh, dan sambungan utuh di hulu.
 * ========================================================================== */

export const PASSIVE_TYPES = ['odp', 'odc', 'closure', 'pop'];
export const ACTIVE_TYPES = ['ont', 'router', 'olt', 'server'];
export const SOURCE_TYPES = ['router', 'olt', 'server', 'pop'];
export const TYPE_RANK = {
  pop: 0,
  router: 1,
  server: 1,
  olt: 2,
  odc: 3,
  closure: 4,
  odp: 5,
  ont: 6,
};

const BAD_NODE_STATUS = new Set(['offline', 'critical', 'fault', 'down']);
const BAD_CABLE_STATUS = new Set(['fault', 'cut', 'down', 'broken']);

export function isPassive(node) {
  return PASSIVE_TYPES.includes(node?.type);
}
export function isActive(node) {
  return ACTIVE_TYPES.includes(node?.type);
}
export function rankOf(node) {
  return TYPE_RANK[node?.type] ?? 9;
}

export function nodeIntrinsicHealthy(node) {
  return !BAD_NODE_STATUS.has(String(node?.status || '').toLowerCase());
}

function pairKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Tentukan apakah langkah cur -> next mengarah ke hulu (mendekati sumber).
 */
export function isUpstreamNeighbor(curNode, nextNode, depth) {
  if (!curNode || !nextNode) return false;
  const dCur = depth.get(curNode.id);
  const dNext = depth.get(nextNode.id);
  if (Number.isFinite(dCur) && Number.isFinite(dNext)) {
    if (dNext < dCur) return true;
    if (dNext > dCur) return false;
  }
  if (curNode.parentId && curNode.parentId === nextNode.id) return true;
  if (nextNode.parentId && nextNode.parentId === curNode.id) return false;
  return rankOf(nextNode) < rankOf(curNode);
}

/**
 * Tentukan node mana yang hulu vs hilir di antara dua node yang bertautan.
 * Mengembalikan `{ upstream, downstream }`.
 */
export function orientPair(nodeA, nodeB, depth) {
  if (!nodeA || !nodeB) return { upstream: nodeA || null, downstream: nodeB || null };
  const dA = depth.get(nodeA.id);
  const dB = depth.get(nodeB.id);
  if (Number.isFinite(dA) && Number.isFinite(dB) && dA !== dB) {
    return dA < dB
      ? { upstream: nodeA, downstream: nodeB }
      : { upstream: nodeB, downstream: nodeA };
  }
  if (nodeB.parentId === nodeA.id) return { upstream: nodeA, downstream: nodeB };
  if (nodeA.parentId === nodeB.id) return { upstream: nodeB, downstream: nodeA };
  const rA = rankOf(nodeA);
  const rB = rankOf(nodeB);
  if (rA !== rB) {
    return rA < rB
      ? { upstream: nodeA, downstream: nodeB }
      : { upstream: nodeB, downstream: nodeA };
  }
  return { upstream: nodeA, downstream: nodeB };
}

function cableFaultInfo(cable, activeFaultCableIds, activeFaultIds, brokenSplicesByCable) {
  if (!cable) return { intact: false, splice: null };
  if (BAD_CABLE_STATUS.has(String(cable.status || '').toLowerCase())) return { intact: false, splice: null };
  if (activeFaultCableIds.has(cable.id)) return { intact: false, splice: null };
  if (cable.faultId && activeFaultIds.has(cable.faultId)) return { intact: false, splice: null };
  const splice = brokenSplicesByCable.get(cable.id) || null;
  if (splice) return { intact: false, splice };
  return { intact: true, splice: null };
}

/**
 * Bangun graf topologi project beserta jarak BFS struktural dari SOURCE_TYPES.
 */
export function buildOrientedGraph(nodes, cables, faults = [], splices = []) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = new Map();
  const ensure = (id) => {
    if (!edges.has(id)) edges.set(id, []);
    return edges.get(id);
  };
  for (const n of nodes) ensure(n.id);

  const activeFaults = faults.filter((f) => f.status === 'active');
  const activeFaultCableIds = new Set(activeFaults.filter((f) => f.cableId).map((f) => f.cableId));
  const activeFaultIds = new Set(activeFaults.map((f) => f.id));
  const brokenSplicesByCable = new Map();
  for (const s of splices) {
    if (s.status !== 'issue') continue;
    if (s.cableFromId) brokenSplicesByCable.set(s.cableFromId, s);
    if (s.cableToId) brokenSplicesByCable.set(s.cableToId, s);
  }

  const cablePairs = new Set();
  for (const c of cables) {
    if (!c.fromNodeId || !c.toNodeId) continue;
    if (!byId.has(c.fromNodeId) || !byId.has(c.toNodeId)) continue;
    const { intact, splice } = cableFaultInfo(c, activeFaultCableIds, activeFaultIds, brokenSplicesByCable);
    cablePairs.add(pairKey(c.fromNodeId, c.toNodeId));
    ensure(c.fromNodeId).push({ neighbor: c.toNodeId, cable: c, intact, splice, parentLink: false });
    ensure(c.toNodeId).push({ neighbor: c.fromNodeId, cable: c, intact, splice, parentLink: false });
  }

  // Link parentId hanya dipakai bila tidak ada kabel fisik antara parent & child,
  // sehingga kabel putus tidak ter-bypass oleh relasi parentId.
  for (const n of nodes) {
    if (n.parentId && byId.has(n.parentId) && !cablePairs.has(pairKey(n.id, n.parentId))) {
      ensure(n.id).push({ neighbor: n.parentId, cable: null, intact: true, splice: null, parentLink: true });
      ensure(n.parentId).push({ neighbor: n.id, cable: null, intact: true, splice: null, parentLink: true });
    }
  }

  // Hitung depth struktural dari sumber (mengabaikan status putus agar arah tetap diketahui saat gangguan).
  const depth = new Map();
  const dq = [];
  const sourceRoots = [
    ...nodes.filter((n) => SOURCE_TYPES.includes(n.type) && nodeIntrinsicHealthy(n)),
    ...nodes.filter((n) => SOURCE_TYPES.includes(n.type) && !nodeIntrinsicHealthy(n)),
  ];
  for (const s of sourceRoots) {
    if (depth.has(s.id)) continue;
    depth.set(s.id, 0);
    dq.push(s.id);
  }
  while (dq.length) {
    const cur = dq.shift();
    const curDepth = depth.get(cur);
    for (const e of edges.get(cur) || []) {
      if (depth.has(e.neighbor)) continue;
      depth.set(e.neighbor, curDepth + 1);
      dq.push(e.neighbor);
    }
  }

  return {
    byId,
    edges,
    depth,
    activeFaultCableIds,
    activeFaultIds,
    brokenSplicesByCable,
  };
}

/**
 * Hitung ulang konektivitas seluruh node dan kabel di project.
 */
export function propagateProject(db, projectId, { at = null } = {}) {
  const stamp = at || new Date().toISOString();
  const nodes = db.nodes.filter((n) => n.projectId === projectId);
  const cables = (db.cables || []).filter((c) => c.projectId === projectId);
  const faults = (db.faults || []).filter((f) => f.projectId === projectId);
  const splices = (db.splices || []).filter((s) => s.projectId === projectId);

  const {
    byId,
    edges,
    depth,
    activeFaultCableIds,
    activeFaultIds,
    brokenSplicesByCable,
  } = buildOrientedGraph(nodes, cables, faults, splices);

  const sources = nodes.filter(
    (n) => SOURCE_TYPES.includes(n.type) && nodeIntrinsicHealthy(n)
  );

  // BFS keterjangkauan dari sumber sehat lewat tepi utuh & node sehat.
  const reachable = new Set();
  const queue = [];
  for (const s of sources) {
    reachable.add(s.id);
    queue.push(s.id);
  }
  while (queue.length) {
    const cur = queue.shift();
    for (const e of edges.get(cur) || []) {
      if (!e.intact) continue;
      const next = byId.get(e.neighbor);
      if (!next || !nodeIntrinsicHealthy(next)) continue;
      if (reachable.has(next.id)) continue;
      reachable.add(next.id);
      queue.push(next.id);
    }
  }

  // Cari penyebab isolasi hanya ke arah hulu agar ONT mati di hilir tidak
  // pernah salah disalahkan sebagai penyebab isolasi ODP/ODC.
  function findCause(node) {
    const seen = new Set([node.id]);
    const q = [node.id];
    while (q.length) {
      const cur = q.shift();
      const curNode = byId.get(cur);
      for (const e of edges.get(cur) || []) {
        const next = byId.get(e.neighbor);
        if (!next) continue;
        if (!isUpstreamNeighbor(curNode, next, depth)) continue;
        if (!e.intact && e.cable) {
          if (e.splice) {
            return { id: e.splice.id, type: 'splice', name: e.splice.name || e.cable.name };
          }
          return { id: e.cable.id, type: 'cable', name: e.cable.name };
        }
        if (!nodeIntrinsicHealthy(next)) {
          return { id: next.id, type: 'node', name: next.name };
        }
        if (seen.has(next.id)) continue;
        seen.add(next.id);
        q.push(next.id);
      }
    }
    return null;
  }

  const changed = [];
  let passiveAffected = 0;
  let connectedCount = 0;

  for (const node of nodes) {
    const hasAnyLink = (edges.get(node.id) || []).length > 0;
    const intrinsicHealthy = nodeIntrinsicHealthy(node);
    let connectivity;
    let faultInherited = false;
    let upstreamFaultSourceId = null;
    let upstreamFaultSourceType = null;
    let upstreamFaultSourceName = null;

    if (!intrinsicHealthy) {
      connectivity = 'fault';
    } else if (reachable.has(node.id)) {
      connectivity = 'connected';
    } else if (!hasAnyLink) {
      connectivity = 'unconnected';
    } else {
      const c = findCause(node);
      if (c) {
        connectivity = 'isolated';
        faultInherited = true;
        upstreamFaultSourceId = c.id;
        upstreamFaultSourceType = c.type;
        upstreamFaultSourceName = c.name || null;
      } else {
        connectivity = 'unconnected';
      }
    }

    if (SOURCE_TYPES.includes(node.type) && connectivity === 'unconnected' && intrinsicHealthy) {
      connectivity = 'connected';
      reachable.add(node.id);
    }

    if (connectivity === 'connected') connectedCount += 1;
    if (isPassive(node) && (connectivity === 'isolated' || connectivity === 'unconnected' || connectivity === 'fault')) {
      passiveAffected += 1;
    }

    const prev = {
      connectivity: node.connectivity || null,
      faultInherited: Boolean(node.faultInherited),
      upstreamFaultSourceId: node.upstreamFaultSourceId || null,
    };
    node.connectivity = connectivity;
    node.faultInherited = faultInherited;
    node.upstreamFaultSourceId = upstreamFaultSourceId;
    node.upstreamFaultSourceType = upstreamFaultSourceType;
    node.upstreamFaultSourceName = upstreamFaultSourceName;
    node.connectivityUpdatedAt = stamp;

    if (
      prev.connectivity !== connectivity ||
      prev.faultInherited !== faultInherited ||
      prev.upstreamFaultSourceId !== upstreamFaultSourceId
    ) {
      changed.push(node.id);
    }
  }

  // Anotasi kabel: arah aliran optik & status keterjangkauan dari hulu.
  const changedCables = [];
  for (const cable of cables) {
    const from = cable.fromNodeId ? byId.get(cable.fromNodeId) : null;
    const to = cable.toNodeId ? byId.get(cable.toNodeId) : null;
    const { upstream, downstream } = orientPair(from, to, depth);
    const { intact, splice } = cableFaultInfo(cable, activeFaultCableIds, activeFaultIds, brokenSplicesByCable);
    const flowDirection = from && to && upstream?.id === to.id ? 'reverse' : 'forward';

    let connectivity = 'unconnected';
    let upstreamFaultSourceId = null;
    let upstreamFaultSourceType = null;
    let upstreamFaultSourceName = null;

    if (!intact) {
      connectivity = 'fault';
      upstreamFaultSourceId = splice?.id || cable.id;
      upstreamFaultSourceType = splice ? 'splice' : 'cable';
      upstreamFaultSourceName = splice?.name || cable.name;
    } else if (upstream && downstream) {
      if (upstream.connectivity === 'connected' && nodeIntrinsicHealthy(upstream)) {
        connectivity = 'connected';
      } else if (upstream.connectivity === 'fault' || upstream.connectivity === 'isolated') {
        connectivity = 'isolated';
        upstreamFaultSourceId = upstream.upstreamFaultSourceId || upstream.id;
        upstreamFaultSourceType = upstream.upstreamFaultSourceType || 'node';
        upstreamFaultSourceName = upstream.upstreamFaultSourceName || upstream.name;
      } else {
        connectivity = 'unconnected';
      }
    } else if (from || to) {
      const single = from || to;
      if (single.connectivity === 'connected') connectivity = 'connected';
      else if (single.connectivity === 'fault' || single.connectivity === 'isolated') {
        connectivity = 'isolated';
        upstreamFaultSourceId = single.upstreamFaultSourceId || single.id;
        upstreamFaultSourceType = single.upstreamFaultSourceType || 'node';
        upstreamFaultSourceName = single.upstreamFaultSourceName || single.name;
      }
    }

    const prevCableConn = cable.connectivity || null;
    const prevFlow = cable.flowDirection || null;
    cable.connectivity = connectivity;
    cable.flowDirection = flowDirection;
    cable.upstreamNodeId = upstream?.id || null;
    cable.downstreamNodeId = downstream?.id || null;
    cable.upstreamFaultSourceId = upstreamFaultSourceId;
    cable.upstreamFaultSourceType = upstreamFaultSourceType;
    cable.upstreamFaultSourceName = upstreamFaultSourceName;

    if (prevCableConn !== connectivity || prevFlow !== flowDirection) {
      changedCables.push(cable.id);
    }
  }

  return {
    projectId,
    total: nodes.length,
    connected: connectedCount,
    sources: sources.length,
    passiveAffected,
    changed,
    changedCables,
    at: stamp,
  };
}

/** Jalankan propagasi untuk semua project (atau daftar projectId). */
export function propagateNetworkStatus(db, projectIds = null, opts = {}) {
  const ids = projectIds
    ? [...new Set(projectIds.filter(Boolean))]
    : [...new Set(db.nodes.map((n) => n.projectId).filter(Boolean))];
  const results = [];
  const changed = new Set();
  const changedCables = new Set();
  for (const id of ids) {
    const r = propagateProject(db, id, opts);
    results.push(r);
    for (const c of r.changed) changed.add(c);
    for (const cb of r.changedCables || []) changedCables.add(cb);
  }
  return { results, changedNodeIds: [...changed], changedCableIds: [...changedCables] };
}

export default {
  propagateProject,
  propagateNetworkStatus,
  buildOrientedGraph,
  orientPair,
  isUpstreamNeighbor,
  nodeIntrinsicHealthy,
  isPassive,
  isActive,
};
