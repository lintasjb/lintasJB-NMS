/* =============================================================================
 * lintasJB NMS — 3-Tier Auto Fault Detection & Topology Sync
 *
 * Mendeteksi otomatis 3 skenario utama gangguan FTTH:
 *   1. Splitter / ODP / ODC / Joint Closure / Sambungan (splice) rusak
 *   2. Kabel putus (arah bebas via graf berorientasi sumber + roll-up ke feeder)
 *   3. ONT mati / drop terputus (hanya bila tidak tercakup gangguan hulu)
 * serta memulihkan fault otomatis begitu kondisi kembali normal.
 * ========================================================================== */

import { haversine, pathLength } from './geo.js';
import { createFault, downstreamNodes, pushActivity, repairFault } from './faults.js';
import {
  buildOrientedGraph,
  isUpstreamNeighbor,
  nodeIntrinsicHealthy,
  orientPair,
  propagateProject,
  rankOf,
} from './topology.js';

const SPLITTER_TYPES = new Set(['odp', 'odc', 'closure']);
const ROLLUP_PARENT_TYPES = new Set(['odc', 'closure']);
const BAD_STATUS = new Set(['offline', 'critical', 'fault', 'down']);

function normKey(value) {
  return String(value || '').replace(/[^a-z0-9]/gi, '').toUpperCase();
}

/**
 * Bangun peta anak ONT langsung tiap splitter/parent (baik dari `ont.parentId`
 * maupun dari kabel langsung antara splitter dan ONT), serta pencari kabel hulu.
 */
function analyzeProjectHierarchy(nodes, cables, faults, splices) {
  const { byId, edges, depth } = buildOrientedGraph(nodes, cables, faults, splices);

  const childOntsByParent = new Map();
  const addChildOnt = (parentId, ont) => {
    if (!parentId || !ont || ont.type !== 'ont') return;
    if (!childOntsByParent.has(parentId)) childOntsByParent.set(parentId, new Map());
    childOntsByParent.get(parentId).set(ont.id, ont);
  };

  for (const ont of nodes) {
    if (ont.type !== 'ont') continue;
    if (ont.parentId && byId.has(ont.parentId)) {
      addChildOnt(ont.parentId, ont);
    }
    for (const e of edges.get(ont.id) || []) {
      if (!e.cable) continue;
      const other = byId.get(e.neighbor);
      if (!other || other.type === 'ont') continue;
      addChildOnt(other.id, ont);
    }
  }

  // Child splitters (ODP/Closure) di bawah ODC/Closure untuk roll-up feeder.
  const childSplittersByParent = new Map();
  const addChildSplitter = (parentId, child) => {
    if (!parentId || !child || !SPLITTER_TYPES.has(child.type)) return;
    if (!childSplittersByParent.has(parentId)) childSplittersByParent.set(parentId, new Map());
    childSplittersByParent.get(parentId).set(child.id, child);
  };

  for (const node of nodes) {
    if (!SPLITTER_TYPES.has(node.type)) continue;
    if (node.parentId && byId.has(node.parentId)) {
      const parent = byId.get(node.parentId);
      if (parent && ROLLUP_PARENT_TYPES.has(parent.type)) {
        addChildSplitter(parent.id, node);
      }
    }
    for (const e of edges.get(node.id) || []) {
      if (!e.cable) continue;
      const other = byId.get(e.neighbor);
      if (!other || !ROLLUP_PARENT_TYPES.has(other.type)) continue;
      if (isUpstreamNeighbor(node, other, depth)) {
        addChildSplitter(other.id, node);
      }
    }
  }

  const intactUpstreamCableFor = (nodeId, { allowFaulted = false } = {}) => {
    const node = byId.get(nodeId);
    if (!node) return null;
    const candidates = (edges.get(nodeId) || []).filter((e) => {
      if (!e.cable) return false;
      if (!allowFaulted && (!e.intact || e.cable.status === 'fault')) return false;
      const other = byId.get(e.neighbor);
      return other && isUpstreamNeighbor(node, other, depth);
    });
    if (candidates.length) {
      candidates.sort((a, b) => rankOf(byId.get(b.neighbor)) - rankOf(byId.get(a.neighbor)));
      return candidates[0].cable;
    }
    // Fallback apabila orientasi sama kedalaman (mis. pulau tanpa source):
    const anyUpstream = cables.find(
      (c) =>
        c.projectId === node.projectId &&
        (allowFaulted || c.status !== 'fault') &&
        ((c.toNodeId === nodeId && rankOf(byId.get(c.fromNodeId)) <= rankOf(node)) ||
          (c.fromNodeId === nodeId && rankOf(byId.get(c.toNodeId)) <= rankOf(node)))
    );
    return anyUpstream || null;
  };

  return {
    byId,
    edges,
    depth,
    childOntsByParent,
    childSplittersByParent,
    intactUpstreamCableFor,
  };
}

function activeFaultKeys(db, projectId) {
  const byDedupe = new Set();
  const byCable = new Set();
  const byNode = new Set();
  for (const f of db.faults || []) {
    if (f.projectId !== projectId || f.status !== 'active') continue;
    if (f.dedupeKey) byDedupe.add(f.dedupeKey);
    if (f.cableId) byCable.add(f.cableId);
    if (f.nodeId) byNode.add(f.nodeId);
  }
  return { byDedupe, byCable, byNode };
}

function collectUpstreamCoveredNodes(db, projectId) {
  const covered = new Set();
  for (const f of db.faults || []) {
    if (f.projectId !== projectId || f.status !== 'active') continue;
    if (f.dedupeKey?.startsWith('auto:ont:')) continue;
    for (const id of f.affectedNodeIds || []) covered.add(id);
    if (f.cableId) {
      const cable = (db.cables || []).find((c) => c.id === f.cableId);
      if (cable) {
        for (const n of downstreamNodes(db, projectId, cable.toNodeId, { cable })) {
          covered.add(n.id);
        }
      }
    } else if (f.nodeId) {
      const node = (db.nodes || []).find((n) => n.id === f.nodeId);
      if (node && node.type !== 'ont') {
        for (const n of downstreamNodes(db, projectId, node.id, { includeStart: true })) {
          covered.add(n.id);
        }
      }
    }
  }
  return covered;
}

function isSplitterHighLoss(onts) {
  const withRx = onts.filter(
    (o) => o.status !== 'offline' && o.rxPower !== null && o.rxPower !== undefined && Number.isFinite(Number(o.rxPower))
  );
  if (withRx.length < 2) return false;
  return withRx.every((o) => Number(o.rxPower) <= -28.5);
}

/**
 * Jalankan deteksi 3 lapis & pemulihan otomatis untuk daftar projectId.
 */
export function correlateProjectFaults(
  db,
  projectIds = null,
  {
    autoCableFault = true,
    createdFaults = [],
    rebootingSerials = new Set(),
    source = 'auto',
    silent = false,
  } = {}
) {
  const ids = projectIds
    ? [...new Set(projectIds.filter(Boolean))]
    : [...new Set((db.nodes || []).map((n) => n.projectId).filter(Boolean))];

  for (const projectId of ids) {
    const projectNodes = (db.nodes || []).filter((n) => n.projectId === projectId);
    const projectCables = (db.cables || []).filter((c) => c.projectId === projectId);
    const projectSplices = (db.splices || []).filter((s) => s.projectId === projectId);

    const {
      childOntsByParent,
      childSplittersByParent,
      intactUpstreamCableFor,
    } = analyzeProjectHierarchy(projectNodes, projectCables, db.faults || [], projectSplices);

    const keys = activeFaultKeys(db, projectId);
    const coveredUpstream = collectUpstreamCoveredNodes(db, projectId);

    // ------------------------------------------------------------------
    // Tier 1A: Sambungan serat (splice) berstatus 'issue'
    // ------------------------------------------------------------------
    for (const splice of projectSplices) {
      if (splice.status !== 'issue') continue;
      const dedupeKey = `auto:splice:${splice.id}`;
      if (keys.byDedupe.has(dedupeKey)) continue;
      const linkedCable =
        projectCables.find((c) => c.id === splice.cableToId && c.status !== 'fault') ||
        projectCables.find((c) => c.id === splice.cableFromId && c.status !== 'fault') ||
        null;
      const res = createFault(db, {
        cable: linkedCable,
        point: [Number(splice.lat), Number(splice.lng)],
        type: 'splice',
        source,
        severity: 'critical',
        dedupeKey,
        title: `Sambungan serat bermasalah: ${splice.name}`,
        description: `Titik sambung ${splice.name} berstatus masalah (redaman ${Number(splice.lossDb || 0).toFixed(2)} dB).`,
        silent,
      });
      createdFaults.push(res.fault);
      keys.byDedupe.add(dedupeKey);
      if (linkedCable) keys.byCable.add(linkedCable.id);
    }

    // ------------------------------------------------------------------
    // Tier 1B: Splitter (ODP / ODC / Closure) rusak eksplisit / redaman parah
    // ------------------------------------------------------------------
    for (const splitter of projectNodes) {
      if (!SPLITTER_TYPES.has(splitter.type)) continue;
      if (coveredUpstream.has(splitter.id)) continue;
      const dedupeKey = `auto:splitter:${splitter.id}`;
      if (keys.byDedupe.has(dedupeKey) || keys.byNode.has(splitter.id)) continue;

      const onts = [...(childOntsByParent.get(splitter.id)?.values() || [])];
      const explicitBroken = BAD_STATUS.has(String(splitter.status || '').toLowerCase());
      const highLoss = isSplitterHighLoss(onts);
      const offlineOnts = onts.filter((o) => o.status === 'offline');
      const allDownNoCable =
        autoCableFault &&
        onts.length >= 2 &&
        offlineOnts.length >= 2 &&
        offlineOnts.length / onts.length >= 0.75 &&
        !intactUpstreamCableFor(splitter.id, { allowFaulted: true });

      if (!explicitBroken && !highLoss && !allDownNoCable) continue;

      const reason = explicitBroken
        ? `Splitter ${splitter.name} berstatus ${splitter.status}.`
        : highLoss
          ? `Seluruh ${onts.length} ONT aktif di ${splitter.name} mengalami redaman optik sangat buruk (<= -28.5 dBm).`
          : `${offlineOnts.length}/${onts.length} ONT pada ${splitter.name} offline tanpa kabel hulu yang putus — indikasi kerusakan splitter.`;

      const res = createFault(db, {
        node: splitter,
        type: 'splitter',
        source,
        severity: 'critical',
        dedupeKey,
        preserveNodeStatus: true,
        title: `Splitter rusak / bermasalah: ${splitter.name}`,
        description: reason,
        silent,
      });
      createdFaults.push(res.fault);
      keys.byDedupe.add(dedupeKey);
      keys.byNode.add(splitter.id);
    }

    // ------------------------------------------------------------------
    // Tier 2: Kabel Putus (>= 2 ONT & >= 75% offline di ODP, + roll-up ODC)
    // ------------------------------------------------------------------
    const coveredAfterTier1 = collectUpstreamCoveredNodes(db, projectId);
    if (autoCableFault) {
      const failingSplitters = new Map();
      for (const node of projectNodes) {
        if (coveredAfterTier1.has(node.id)) continue;
        if (!SPLITTER_TYPES.has(node.type) && !['olt', 'router', 'pop'].includes(node.type)) continue;
        if (BAD_STATUS.has(String(node.status || '').toLowerCase())) continue;
        const onts = [...(childOntsByParent.get(node.id)?.values() || [])];
        if (onts.length < 2) continue;
        const offline = onts.filter((o) => o.status === 'offline');
        if (offline.length >= 2 && offline.length / onts.length >= 0.75) {
          failingSplitters.set(node.id, { node, total: onts.length, offline });
        }
      }

      const rolledUpChildren = new Set();
      for (const [parentId, childMap] of childSplittersByParent) {
        const parent = projectNodes.find((n) => n.id === parentId);
        if (!parent || BAD_STATUS.has(String(parent.status || '').toLowerCase())) continue;
        if (coveredAfterTier1.has(parentId)) continue;
        const totalChildren = childMap.size;
        if (totalChildren < 2) continue;
        const failingChildren = [...childMap.values()].filter((c) => failingSplitters.has(c.id));
        if (failingChildren.length >= 2 && failingChildren.length / totalChildren >= 0.75) {
          const feederCable = intactUpstreamCableFor(parentId);
          if (feederCable && !keys.byCable.has(feederCable.id)) {
            const dedupeKey = `auto:${parentId}`;
            if (!keys.byDedupe.has(dedupeKey)) {
              const res = createFault(db, {
                cable: feederCable,
                ratio: 0.55,
                source: source === 'auto' ? 'genieacs' : source,
                severity: 'critical',
                dedupeKey,
                title: `Dugaan kabel utama putus menuju ${parent.name}`,
                description: `${failingChildren.length}/${totalChildren} splitter di bawah ${parent.name} (${failingChildren.map((c) => c.name).slice(0, 3).join(', ')}) terputus bersamaan.`,
                silent,
              });
              createdFaults.push(res.fault);
              keys.byDedupe.add(dedupeKey);
              keys.byCable.add(feederCable.id);
            }
            for (const c of failingChildren) rolledUpChildren.add(c.id);
          }
        }
      }

      for (const [parentId, info] of failingSplitters) {
        if (rolledUpChildren.has(parentId)) continue;
        const dedupeKey = `auto:${parentId}`;
        if (keys.byDedupe.has(dedupeKey)) continue;
        const cable = intactUpstreamCableFor(parentId);
        if (!cable || keys.byCable.has(cable.id)) continue;
        const res = createFault(db, {
          cable,
          ratio: 0.55,
          source: source === 'auto' ? 'genieacs' : source,
          severity: 'critical',
          dedupeKey,
          title: `Dugaan kabel putus menuju ${info.node.name}`,
          description: `${info.offline.length}/${info.total} ONT di ${info.node.name} offline bersamaan. Sistem mengkorelasikan gangguan pada ${cable.name}.`,
          silent,
        });
        createdFaults.push(res.fault);
        keys.byDedupe.add(dedupeKey);
        keys.byCable.add(cable.id);
      }
    }

    // Re-evaluasi propagasi dan pemulihan sebelum deteksi ONT individu
    // sehingga ONT di hilir kabel/splitter putus tidak ikut memicu fault ONT.
    propagateProject(db, projectId);
    const coveredAfter = collectUpstreamCoveredNodes(db, projectId);

    // ------------------------------------------------------------------
    // Tier 3: ONT Mati Individu (tidak terisolasi hulu & tidak sedang reboot)
    // ------------------------------------------------------------------
    for (const ont of projectNodes) {
      if (ont.type !== 'ont' || ont.status !== 'offline') continue;
      if (coveredAfter.has(ont.id)) continue;
      const serialKey = normKey(ont.genieacsSerial || ont.serial);
      if (serialKey && rebootingSerials.has(serialKey)) continue;

      const dedupeKey = `auto:ont:${ont.id}`;
      if (keys.byDedupe.has(dedupeKey) || keys.byNode.has(ont.id)) continue;

      const dropCable = projectCables.find(
        (c) =>
          c.type === 'drop' &&
          c.status !== 'fault' &&
          (c.toNodeId === ont.id || c.fromNodeId === ont.id)
      );
      const res = createFault(db, {
        node: ont,
        type: 'device',
        source,
        severity: 'major',
        dedupeKey,
        preserveNodeStatus: true,
        title: `ONT mati: ${ont.name}`,
        description: dropCable
          ? `ONT ${ont.name} offline sementara jalur hulu normal. Periksa daya ONT atau kabel drop ${dropCable.name}.`
          : `ONT ${ont.name} terdeteksi offline sementara splitter/jalur hulu normal.`,
        silent,
      });
      createdFaults.push(res.fault);
      keys.byDedupe.add(dedupeKey);
      keys.byNode.add(ont.id);
    }

    // ------------------------------------------------------------------
    // Pemulihan Otomatis Fault Lama / Pulih
    // ------------------------------------------------------------------
    resolveRecoveredProjectFaults(db, projectId, {
      autoCableFault,
      rebootingSerials,
      silent,
    });
    propagateProject(db, projectId);
  }
}

export function resolveRecoveredProjectFaults(
  db,
  projectId = null,
  { autoCableFault = true, rebootingSerials = new Set(), silent = false } = {}
) {
  const now = new Date().toISOString();
  const projectMap = new Map();
  const getCtx = (pid) => {
    if (!projectMap.has(pid)) {
      const nodes = (db.nodes || []).filter((n) => n.projectId === pid);
      const cables = (db.cables || []).filter((c) => c.projectId === pid);
      const splices = (db.splices || []).filter((s) => s.projectId === pid);
      const hierarchy = analyzeProjectHierarchy(nodes, cables, db.faults || [], splices);
      const covered = collectUpstreamCoveredNodes(db, pid);
      projectMap.set(pid, { nodes, cables, splices, hierarchy, covered });
    }
    return projectMap.get(pid);
  };

  for (const fault of db.faults || []) {
    if (fault.status !== 'active' || !fault.dedupeKey?.startsWith('auto:')) continue;
    if (projectId && fault.projectId !== projectId) continue;
    const ctx = getCtx(fault.projectId);

    if (fault.dedupeKey.startsWith('auto:ont:')) {
      const ontId = fault.dedupeKey.slice('auto:ont:'.length);
      const ont = ctx.nodes.find((n) => n.id === ontId);
      const serialKey = normKey(ont?.genieacsSerial || ont?.serial);
      const rebooting = Boolean(serialKey && rebootingSerials.has(serialKey));
      if (!ont || ont.status !== 'offline' || ctx.covered.has(ont.id) || rebooting) {
        fault.autoResolvedAt = now;
        repairFault(db, fault, { silent });
      }
      continue;
    }

    if (fault.dedupeKey.startsWith('auto:splice:')) {
      const spliceId = fault.dedupeKey.slice('auto:splice:'.length);
      const splice = ctx.splices.find((s) => s.id === spliceId);
      if (!splice || splice.status !== 'issue') {
        fault.autoResolvedAt = now;
        repairFault(db, fault, { silent });
      }
      continue;
    }

    if (fault.dedupeKey.startsWith('auto:splitter:')) {
      const splitterId = fault.dedupeKey.slice('auto:splitter:'.length);
      const splitter = ctx.nodes.find((n) => n.id === splitterId);
      if (!splitter) {
        fault.autoResolvedAt = now;
        repairFault(db, fault, { silent });
        continue;
      }
      const onts = [...(ctx.hierarchy.childOntsByParent.get(splitterId)?.values() || [])];
      const explicitBroken = !nodeIntrinsicHealthy(splitter);
      const highLoss = isSplitterHighLoss(onts);
      const offline = onts.filter((o) => o.status === 'offline');
      const noCableStillDown =
        autoCableFault &&
        onts.length >= 2 &&
        offline.length >= 2 &&
        offline.length / onts.length >= 0.5 &&
        !ctx.hierarchy.intactUpstreamCableFor(splitterId, { allowFaulted: true });
      if (!explicitBroken && !highLoss && !noCableStillDown) {
        fault.autoResolvedAt = now;
        repairFault(db, fault, { silent });
      }
      continue;
    }

    // Legacy / Tier 2 cable fault: `auto:<parentId>`
    if (!autoCableFault) continue;
    const parentId = fault.dedupeKey.slice('auto:'.length);
    const parent = ctx.nodes.find((n) => n.id === parentId);
    if (!parent) {
      fault.autoResolvedAt = now;
      repairFault(db, fault, { silent });
      continue;
    }

    const onts = [...(ctx.hierarchy.childOntsByParent.get(parentId)?.values() || [])];
    const offlineOnts = onts.filter((o) => o.status === 'offline');
    const directStillDown = onts.length >= 2 && offlineOnts.length >= 2 && offlineOnts.length / onts.length >= 0.5;

    const childSplitters = [...(ctx.hierarchy.childSplittersByParent.get(parentId)?.values() || [])];
    let rollupStillDown = false;
    if (childSplitters.length >= 2) {
      const downChildren = childSplitters.filter((cs) => {
        const subOnts = [...(ctx.hierarchy.childOntsByParent.get(cs.id)?.values() || [])];
        const subOff = subOnts.filter((o) => o.status === 'offline');
        return subOnts.length >= 2 && subOff.length >= 2 && subOff.length / subOnts.length >= 0.5;
      });
      rollupStillDown = downChildren.length >= 2 && downChildren.length / childSplitters.length >= 0.5;
    }

    if (!directStillDown && !rollupStillDown) {
      fault.autoResolvedAt = now;
      repairFault(db, fault, { silent });
    }
  }
}

/**
 * Rapikan & sinkronkan tautan topologi pada project:
 * - Tautkan ujung kabel yang kosong (`fromNodeId` / `toNodeId`) ke node terdekat (<= 40m).
 * - Lengkapi `parentId` yang kosong dari kabel terhubung (menggunakan orientasi sumber).
 * - Jalankan korelasi gangguan & propagasi ulang.
 */
export function syncProjectTopologyLinks(db, projectId, { maxSnapMeters = 40, user = null } = {}) {
  const projectNodes = (db.nodes || []).filter((n) => n.projectId === projectId);
  const projectCables = (db.cables || []).filter((c) => c.projectId === projectId);
  const byId = new Map(projectNodes.map((n) => [n.id, n]));
  const now = new Date().toISOString();

  let linkedCables = 0;
  let inferredParents = 0;

  const nearestNodeTo = (point, skipId = null) => {
    if (!Array.isArray(point) || point.length < 2) return null;
    let best = null;
    for (const n of projectNodes) {
      if (n.id === skipId) continue;
      const d = haversine(point, [n.lat, n.lng]);
      if (d <= maxSnapMeters && (!best || d < best.d)) best = { node: n, d };
    }
    return best?.node || null;
  };

  for (const cable of projectCables) {
    if (!Array.isArray(cable.path) || cable.path.length < 2) continue;
    let touched = false;
    if (!cable.fromNodeId || !byId.has(cable.fromNodeId)) {
      const match = nearestNodeTo(cable.path[0], cable.toNodeId);
      if (match) {
        cable.fromNodeId = match.id;
        cable.path[0] = [Number(match.lat.toFixed(7)), Number(match.lng.toFixed(7))];
        touched = true;
      }
    }
    if (!cable.toNodeId || !byId.has(cable.toNodeId)) {
      const match = nearestNodeTo(cable.path[cable.path.length - 1], cable.fromNodeId);
      if (match) {
        cable.toNodeId = match.id;
        cable.path[cable.path.length - 1] = [Number(match.lat.toFixed(7)), Number(match.lng.toFixed(7))];
        touched = true;
      }
    }
    if (touched) {
      cable.lengthM = Math.round(pathLength(cable.path));
      cable.updatedAt = now;
      linkedCables += 1;
    }
  }

  const graph = buildOrientedGraph(projectNodes, projectCables, db.faults || [], db.splices || []);
  for (const cable of projectCables) {
    if (!cable.fromNodeId || !cable.toNodeId) continue;
    const from = byId.get(cable.fromNodeId);
    const to = byId.get(cable.toNodeId);
    if (!from || !to) continue;
    const { upstream, downstream } = orientPair(from, to, graph.depth);
    if (upstream && downstream && !downstream.parentId && downstream.id !== upstream.id) {
      downstream.parentId = upstream.id;
      downstream.updatedAt = now;
      inferredParents += 1;
    }
  }

  const createdFaults = [];
  const autoCableFault = db.settings?.monitor?.autoCableFault !== false;
  correlateProjectFaults(db, [projectId], { autoCableFault, createdFaults, source: 'auto' });
  const topo = propagateProject(db, projectId);

  if (user && (linkedCables || inferredParents)) {
    pushActivity(db, {
      userId: user.id,
      userName: user.name,
      projectId,
      action: 'topology.sync',
      detail: `Sinkronisasi topologi: ${linkedCables} ujung kabel ditautkan, ${inferredParents} parent dilengkapi, ${createdFaults.length} gangguan baru terdeteksi.`,
    });
  }

  return {
    linkedCables,
    inferredParents,
    createdFaults: createdFaults.length,
    topology: topo,
  };
}
