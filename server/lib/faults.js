import { pointAtDistance, pathLength, formatDistance, formatCoord } from './geo.js';
import { emitEvent } from './events.js';
import { randomToken } from './secret.js';
import { buildOrientedGraph, isUpstreamNeighbor, orientPair } from './topology.js';

export function uid(prefix = 'id') {
  return `${prefix}_${randomToken(9).replace(/[-_]/g, '').slice(0, 14)}`;
}

export function pushActivity(db, { userId, userName, projectId, action, detail }) {
  db.activity.unshift({
    id: uid('act'),
    userId: userId || null,
    userName: userName || 'Sistem',
    projectId: projectId || null,
    action,
    detail,
    at: new Date().toISOString(),
  });
  db.activity = db.activity.slice(0, 500);
}

export function createAlarm(db, data) {
  const now = new Date().toISOString();
  if (data.dedupeKey) {
    const existing = db.alarms.find(
      (a) => a.dedupeKey === data.dedupeKey && !a.resolved
    );
    if (existing) {
      existing.lastSeenAt = now;
      existing.count = (existing.count || 1) + 1;
      return { alarm: existing, created: false };
    }
  }
  const alarm = {
    id: uid('alm'),
    projectId: data.projectId || null,
    severity: data.severity || 'warning',
    category: data.category || 'system',
    title: data.title || 'Peringatan jaringan',
    message: data.message || '',
    nodeId: data.nodeId || null,
    cableId: data.cableId || null,
    faultId: data.faultId || null,
    source: data.source || 'system',
    dedupeKey: data.dedupeKey || null,
    acknowledged: false,
    acknowledgedBy: null,
    acknowledgedAt: null,
    resolved: false,
    createdAt: now,
    lastSeenAt: now,
    count: 1,
  };
  db.alarms.unshift(alarm);
  db.alarms = db.alarms.slice(0, 1000);
  return { alarm, created: true };
}

export function resolveAlarmByKey(db, dedupeKey) {
  const now = new Date().toISOString();
  const changed = [];
  for (const alarm of db.alarms) {
    if (alarm.dedupeKey === dedupeKey && !alarm.resolved) {
      alarm.resolved = true;
      alarm.resolvedAt = now;
      changed.push(alarm);
    }
  }
  return changed;
}

export function resolveAlarmsByFault(db, faultId) {
  const now = new Date().toISOString();
  for (const alarm of db.alarms) {
    if (alarm.faultId === faultId && !alarm.resolved) {
      alarm.resolved = true;
      alarm.resolvedAt = now;
    }
  }
}

/**
 * BFS downstream from a node or cut cable using source-oriented FTTH graph
 * (handles both `from -> to`, reversed `to -> from` cables, and `parentId` links).
 */
export function downstreamNodes(db, projectId, startNodeId, { cable = null, includeStart = false } = {}) {
  const nodes = db.nodes.filter((n) => n.projectId === projectId);
  const cables = (db.cables || []).filter((c) => c.projectId === projectId);
  const splices = (db.splices || []).filter((s) => s.projectId === projectId);
  const { byId, edges, depth } = buildOrientedGraph(nodes, cables, [], splices);

  let rootId = startNodeId;
  let blockNeighborId = null;
  if (cable) {
    const from = cable.fromNodeId ? byId.get(cable.fromNodeId) : null;
    const to = cable.toNodeId ? byId.get(cable.toNodeId) : null;
    const { upstream, downstream } = orientPair(from, to, depth);
    rootId = downstream?.id || to?.id || from?.id || startNodeId;
    blockNeighborId = upstream?.id || null;
  }
  if (!rootId || !byId.has(rootId)) return [];

  const seen = new Set([rootId]);
  if (blockNeighborId) seen.add(blockNeighborId);
  const queue = [rootId];
  const result = [];
  if (cable || includeStart) {
    const startNode = byId.get(rootId);
    if (startNode) result.push(startNode);
  }
  while (queue.length && result.length < 2000) {
    const currentId = queue.shift();
    const curNode = byId.get(currentId);
    for (const e of edges.get(currentId) || []) {
      const nextId = e.neighbor;
      if (!nextId || seen.has(nextId)) continue;
      const nextNode = byId.get(nextId);
      if (!nextNode) continue;
      // Hanya turun ke hilir (lawan arah dari isUpstreamNeighbor).
      if (!isUpstreamNeighbor(nextNode, curNode, depth)) continue;
      seen.add(nextId);
      result.push(nextNode);
      queue.push(nextId);
    }
  }
  return result;
}

export function nearestNode(nodes, point, types = null) {
  let best = null;
  for (const node of nodes) {
    if (types && !types.includes(node.type)) continue;
    const d = Math.hypot(node.lat - point[0], node.lng - point[1]);
    if (!best || d < best.distance) best = { node, distance: d };
  }
  return best?.node || null;
}

/**
 * Create a fiber cut fault: interpolate the fault point, list downstream
 * customers, flag the cable, raise a critical alarm and broadcast realtime
 * events (map animation + siren are triggered client-side).
 */
export function createFault(db, {
  cable,
  distanceM,
  ratio,
  type = null,
  source = 'manual',
  severity = 'critical',
  title,
  description,
  node = null,
  point: explicitPoint = null,
  dedupeKey = null,
  user = null,
  silent = false,
  preserveNodeStatus = false,
}) {
  const now = new Date().toISOString();
  let point = Array.isArray(explicitPoint) && explicitPoint.length >= 2 ? explicitPoint : null;
  let totalM = cable ? cable.lengthM || pathLength(cable.path) : 0;
  let along = 0;
  if (cable && !point) {
    if (Array.isArray(cable.path) && cable.path.length) {
      const target = Number.isFinite(Number(distanceM))
        ? Number(distanceM)
        : Math.max(0, Math.min(1, Number(ratio) || 0.5)) * totalM;
      const at = pointAtDistance(cable.path, target);
      if (at) {
        point = at.point;
        along = at.distanceM;
        totalM = at.totalM || totalM;
      }
    } else {
      const from = db.nodes.find((n) => n.id === cable.fromNodeId);
      const to = db.nodes.find((n) => n.id === cable.toNodeId);
      if (from && to) point = [(from.lat + to.lat) / 2, (from.lng + to.lng) / 2];
    }
  } else if (!point && node) {
    point = [node.lat, node.lng];
  }
  if (!point) throw new Error('Tidak dapat menentukan titik gangguan.');

  const impactedTypes = new Set(['ont', 'odp', 'odc', 'closure']);
  const affected = cable
    ? downstreamNodes(db, cable.projectId, cable.toNodeId, { cable }).filter((n) => impactedTypes.has(n.type))
    : node && ['odp', 'odc', 'closure', 'olt', 'router', 'pop'].includes(node.type)
      ? downstreamNodes(db, node.projectId, node.id).filter((n) => impactedTypes.has(n.type))
      : [];
  const affectedIds = affected.map((n) => n.id);
  const projectId = cable?.projectId || node?.projectId || null;
  const faultType = type || (cable ? 'cut' : ['odp', 'odc', 'closure'].includes(node?.type) ? 'splitter' : 'device');

  const fault = {
    id: uid('flt'),
    projectId,
    cableId: cable?.id || null,
    nodeId: node?.id || null,
    type: faultType,
    source,
    severity,
    status: 'active',
    distanceM: Math.round(along),
    totalM: Math.round(totalM),
    ratio: totalM ? along / totalM : 0,
    point,
    title:
      title ||
      (cable
        ? `Kabel ${cable.name} terdeteksi putus`
        : faultType === 'splitter'
          ? `Splitter bermasalah: ${node?.name || ''}`
          : `Gangguan perangkat ${node?.name || ''}`),
    description:
      description ||
      (cable
        ? `Terdeteksi gangguan pada ${formatDistance(along)} dari sisi A (${formatCoord(point)}).`
        : `Perangkat ${node?.name || ''} tidak merespons.`),
    affectedNodeIds: affectedIds,
    dedupeKey,
    detectedAt: now,
    resolvedAt: null,
  };

  db.faults.unshift(fault);
  if (cable) {
    cable.status = 'fault';
    cable.faultId = fault.id;
    cable.updatedAt = now;
  }
  if (node && !preserveNodeStatus) {
    node.status = node.type === 'ont' ? 'offline' : 'critical';
    node.updatedAt = now;
  }

  const { alarm, created } = createAlarm(db, {
    projectId,
    severity,
    category: cable ? 'fault' : faultType === 'splitter' ? 'splitter' : 'device',
    title: fault.title,
    message: `${fault.description}${affected.length ? ` • ${affected.length} node terdampak.` : ''}`,
    nodeId: node?.id || null,
    cableId: cable?.id || null,
    faultId: fault.id,
    source,
    dedupeKey: dedupeKey ? `fault:${dedupeKey}` : null,
  });

  pushActivity(db, {
    userId: user?.id,
    userName: user?.name,
    projectId,
    action: cable ? 'fault.cut' : faultType === 'splitter' ? 'fault.splitter' : 'fault.device',
    detail: fault.title,
  });

  if (!silent) {
    emitEvent('fault', { fault, cable, alarm, affected, actorId: user?.id || null });
    if (created) emitEvent('alarm', { alarm });
    emitEvent('nodes', { affectedNodeIds: [node?.id, ...affectedIds].filter(Boolean) });
  }
  return { fault, alarm, affected };
}

/** Repair a fault and restore attached cable/node status. */
export function repairFault(db, fault, { user = null, silent = false } = {}) {
  if (!fault || fault.status === 'resolved') return fault;
  const now = new Date().toISOString();
  fault.status = 'resolved';
  fault.resolvedAt = now;
  const cable = fault.cableId ? db.cables.find((c) => c.id === fault.cableId) : null;
  if (cable && cable.faultId === fault.id) {
    cable.status = 'active';
    cable.faultId = null;
    cable.updatedAt = now;
  }
  const node = fault.nodeId ? db.nodes.find((n) => n.id === fault.nodeId) : null;
  if (node && node.status !== 'online' && node.status !== 'maintenance') {
    node.status = 'online';
    node.updatedAt = now;
  }
  for (const id of fault.affectedNodeIds || []) {
    const n = db.nodes.find((x) => x.id === id);
    if (n && n.status === 'offline') {
      n.status = 'online';
      n.updatedAt = now;
    }
  }
  if (fault.dedupeKey?.startsWith('auto:splice:')) {
    const spliceId = fault.dedupeKey.slice('auto:splice:'.length);
    const splice = (db.splices || []).find((s) => s.id === spliceId);
    if (splice && splice.status === 'issue') {
      splice.status = 'done';
      splice.updatedAt = now;
    }
  }
  resolveAlarmsByFault(db, fault.id);
  pushActivity(db, {
    userId: user?.id,
    userName: user?.name,
    projectId: fault.projectId,
    action: 'fault.repair',
    detail: `Gangguan dipulihkan: ${fault.title}`,
  });
  if (!silent) {
    emitEvent('fault:resolved', { fault, cable, actorId: user?.id || null });
    emitEvent('nodes', { affectedNodeIds: fault.affectedNodeIds || [] });
  }
  return fault;
}

export default { createFault, repairFault, createAlarm, downstreamNodes };
