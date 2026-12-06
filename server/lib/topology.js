/* =============================================================================
 * lintasJB NMS — Topology propagation (node pasif ikut gangguan hulu)
 *
 * Setiap node mendapat field TURUNAN (tidak menimpa `status` intrinsik):
 *   connectivity: 'connected' | 'unconnected' | 'isolated' | 'fault'
 *   faultInherited: boolean       // gangguan diwarisi dari hulu
 *   upstreamFaultSourceId: string // id node kabel/sumber penyebab isolasi
 *   upstreamFaultSourceType: 'node' | 'cable' | null
 *   affectedBy: string[]          // rantai id penyebab (debug/audit)
 *
 * Aturan:
 *  - Node PASIF (odp/odc/closure/pop) tidak punya stack sendiri; keterjangkauannya
 *    sepenuhnya dari sumber aktif + kabel yang utuh di hulu.
 *  - Node AKTIF (ont/router/olt/server) punya status sendiri; bila aktif di hulu
 *    gangguan, pasif di hilir ikut `isolated`.
 *  - Kabel `status='fault'` atau punya `faultId` aktif memutus jalur.
 *  - Keterjangkauan dihitung BFS dari sumber aktif sehat.
 * ========================================================================== */

export const PASSIVE_TYPES = ['odp', 'odc', 'closure', 'pop'];
export const ACTIVE_TYPES = ['ont', 'router', 'olt', 'server'];
export const SOURCE_TYPES = ['router', 'olt', 'server', 'pop']; // sumber keterjangkauan

const BAD_NODE_STATUS = new Set(['offline', 'critical', 'fault', 'down']);
const BAD_CABLE_STATUS = new Set(['fault', 'cut', 'down', 'broken']);

export function isPassive(node) {
  return PASSIVE_TYPES.includes(node?.type);
}
export function isActive(node) {
  return ACTIVE_TYPES.includes(node?.type);
}

function nodeIntrinsicHealthy(node) {
  return !BAD_NODE_STATUS.has(String(node?.status || '').toLowerCase());
}

function cableIntact(cable, activeFaultCableIds) {
  if (!cable) return false;
  if (BAD_CABLE_STATUS.has(String(cable.status || '').toLowerCase())) return false;
  if (cable.faultId && activeFaultCableIds.has(cable.faultId)) return false;
  return true;
}

/** Bangun adjacency tanpa arah untuk keterjangkauan. */
function pairKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function buildAdjacency(nodes, cables, activeFaultCableIds) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = new Map(); // nodeId -> [{neighbor, cable, intact}]
  const ensure = (id) => { if (!edges.has(id)) edges.set(id, []); return edges.get(id); };
  for (const n of nodes) ensure(n.id);
  const cablePairs = new Set();
  // cable links
  for (const c of cables) {
    if (!c.fromNodeId || !c.toNodeId) continue;
    if (!byId.has(c.fromNodeId) || !byId.has(c.toNodeId)) continue;
    const intact = cableIntact(c, activeFaultCableIds);
    cablePairs.add(pairKey(c.fromNodeId, c.toNodeId));
    ensure(c.fromNodeId).push({ neighbor: c.toNodeId, cable: c, intact, parentLink: false });
    ensure(c.toNodeId).push({ neighbor: c.fromNodeId, cable: c, intact, parentLink: false });
  }
  // parentId links (parent → child): hanya dipakai bila belum ada kabel fisik
  // antara kedua node agar kabel putus tidak ter-bypass oleh parentLink.
  for (const n of nodes) {
    if (n.parentId && byId.has(n.parentId) && byId.has(n.id) && !cablePairs.has(pairKey(n.id, n.parentId))) {
      ensure(n.id).push({ neighbor: n.parentId, cable: null, intact: true, parentLink: true });
      ensure(n.parentId).push({ neighbor: n.id, cable: null, intact: true, parentLink: true });
    }
  }
  return { byId, edges };
}

/**
 * Hitung ulang konektivitas seluruh node di project.
 * Mutasi ringan: menulis field turunan pada objek node. Mengembalikan ringkasan + daftar perubahan.
 */
export function propagateProject(db, projectId, { at = null } = {}) {
  const stamp = at || new Date().toISOString();
  const nodes = db.nodes.filter((n) => n.projectId === projectId);
  const cables = (db.cables || []).filter((c) => c.projectId === projectId);
  const activeFaultCableIds = new Set(
    (db.faults || []).filter((f) => f.status === 'active' && f.cableId).map((f) => f.cableId)
  );
  const { byId, edges } = buildAdjacency(nodes, cables, activeFaultCableIds);

  // Sumber aktif sehat
  const sources = nodes.filter(
    (n) => SOURCE_TYPES.includes(n.type) && nodeIntrinsicHealthy(n)
  );

  // BFS keterjangkauan dari sumber, hanya lewat tepi utuh + node sehat
  const reachable = new Set();
  const queue = [];
  for (const s of sources) { reachable.add(s.id); queue.push(s.id); }
  // Penyebab isolasi per node (untuk upstreamFaultSource*)
  const cause = new Map(); // nodeId -> {id, type}
  while (queue.length) {
    const cur = queue.shift();
    const curNode = byId.get(cur);
    for (const e of edges.get(cur) || []) {
      if (!e.intact) continue;
      const next = byId.get(e.neighbor);
      if (!next) continue;
      if (!nodeIntrinsicHealthy(next)) continue; // node rusak memutus rantai
      if (reachable.has(next.id)) continue;
      reachable.add(next.id);
      queue.push(next.id);
    }
  }

  // Tentukan penyebab isolasi: cari tepi rusak / node rusak di hulu yang memutus.
  function findCause(node) {
    // BFS membalik untuk menemukan kabel rusak terdekat atau node rusak di hulu.
    const seen = new Set([node.id]);
    const q = [node.id];
    while (q.length) {
      const cur = q.shift();
      for (const e of edges.get(cur) || []) {
        const next = byId.get(e.neighbor);
        if (!next) continue;
        if (!e.intact && e.cable) return { id: e.cable.id, type: 'cable', name: e.cable.name };
        if (!nodeIntrinsicHealthy(next)) return { id: next.id, type: 'node', name: next.name };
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
    const hasAnyLink =
      (edges.get(node.id) || []).length > 0;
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

    // source nodes tanpa kabel tidak dianggap "unconnected" — mereka sumber. 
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

  return {
    projectId,
    total: nodes.length,
    connected: connectedCount,
    sources: sources.length,
    passiveAffected,
    changed,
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
  for (const id of ids) {
    const r = propagateProject(db, id, opts);
    results.push(r);
    for (const c of r.changed) changed.add(c);
  }
  return { results, changedNodeIds: [...changed] };
}

export default { propagateProject, propagateNetworkStatus, isPassive, isActive };
