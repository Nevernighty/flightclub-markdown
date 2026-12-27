"use strict";

const MAX_CANVAS_BYTES = 1_048_576;
const MAX_CANVAS_NODES = 2500;
const MAX_CANVAS_EDGES = 7500;
const STANDARD_CANVAS_NODE_TYPES = Object.freeze(["text", "file", "link", "group"]);
const SAFE_CANVAS_NODE_TYPE_RE = /^[a-zA-Z0-9_-]{1,40}$/;

const UTF8_TEXT_ENCODER = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

function utf8ByteLength(str) {
  if (UTF8_TEXT_ENCODER) {
    return UTF8_TEXT_ENCODER.encode(str).byteLength;
  }
  return str.length;
}

function validateCanvasDocument(raw) {
  if (typeof raw !== "string" || raw.includes("\0") || utf8ByteLength(raw) > MAX_CANVAS_BYTES) {
    return { ok: false, code: "CONTENT_LIMIT", status: 413, doc: null };
  }
  const trimmed = raw.replace(/^\uFEFF/, "").trim();
  if (!trimmed) {
    return { ok: false, code: "INVALID_CANVAS", status: 422, doc: null };
  }
  let doc;
  try {
    doc = JSON.parse(trimmed);
  } catch {
    return { ok: false, code: "INVALID_CANVAS", status: 422, doc: null };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, code: "INVALID_CANVAS", status: 422, doc: null };
  }
  const nodes = doc.nodes === undefined ? [] : doc.nodes;
  const edges = doc.edges === undefined ? [] : doc.edges;
  if (!Array.isArray(nodes) || !Array.isArray(edges) || nodes.length > MAX_CANVAS_NODES || edges.length > MAX_CANVAS_EDGES) {
    return { ok: false, code: "INVALID_CANVAS", status: 422, doc: null };
  }
  const ids = new Set();
  for (const node of nodes) {
    if (
      !node ||
      typeof node !== "object" ||
      typeof node.id !== "string" ||
      !node.id ||
      ids.has(node.id) ||
      typeof node.type !== "string" ||
      !SAFE_CANVAS_NODE_TYPE_RE.test(node.type)
    ) {
      return { ok: false, code: "INVALID_CANVAS", status: 422, doc: null };
    }
    ids.add(node.id);
  }
  const edgeIds = new Set();
  for (const edge of edges) {
    if (
      !edge ||
      typeof edge !== "object" ||
      typeof edge.id !== "string" ||
      !edge.id ||
      edgeIds.has(edge.id) ||
      typeof edge.fromNode !== "string" ||
      typeof edge.toNode !== "string" ||
      !ids.has(edge.fromNode) ||
      !ids.has(edge.toNode)
    ) {
      return { ok: false, code: "INVALID_CANVAS", status: 422, doc: null };
    }
    edgeIds.add(edge.id);
  }
  return { ok: true, code: null, status: 200, doc: { ...doc, nodes, edges } };
}

function readCanvas(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const doc = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
    const { nodes = [], edges = [] } = doc;
    for (const items of [nodes, edges]) {
      if (!Array.isArray(items) || items.some(item => !item || typeof item.id !== "string" || !item.id)) return null;
      if (new Set(items.map(item => item.id)).size !== items.length) return null;
    }
    const ids = new Set(nodes.map(node => node.id));
    if (edges.some(edge => !ids.has(edge.fromNode) || !ids.has(edge.toNode))) return null;
    return { ...doc, nodes, edges };
  } catch { return null; }
}

function sanitizeCanvasJson(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const doc = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
    const { nodes = [], edges = [] } = doc;
    for (const items of [nodes, edges]) {
      if (!Array.isArray(items) || items.some(item => !item || typeof item.id !== "string" || !item.id)) return null;
      if (new Set(items.map(item => item.id)).size !== items.length) return null;
    }
    const ids = new Set(nodes.map(node => node.id));
    const validEdges = edges.filter(edge => typeof edge.fromNode === "string" && typeof edge.toNode === "string" && ids.has(edge.fromNode) && ids.has(edge.toNode));
    const prunedEdges = edges.length - validEdges.length;
    const cleanDoc = { ...doc, nodes, edges: validEdges };
    return {
      doc: cleanDoc,
      text: prunedEdges > 0 ? serialize(cleanDoc) : raw,
      prunedEdges,
    };
  } catch { return null; }
}

function stableJson(value) {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

const same = (a, b) => stableJson(a) === stableJson(b);
const serialize = value => JSON.stringify(value, null, 2) + "\n";

function canonicalCanvasJson(raw, { stripMediaUrl = true, ignoreOrder = true } = {}) {
  const doc = readCanvas(raw);
  if (!doc) return null;
  const nodes = doc.nodes.map((node) => {
    if (!stripMediaUrl || !Object.hasOwn(node, "fc_media_url")) return node;
    const { fc_media_url: _drop, ...rest } = node;
    return rest;
  });
  const edges = [...doc.edges];
  if (ignoreOrder) {
    nodes.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    edges.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  return stableJson({ ...doc, nodes, edges });
}

function canvasContentEquals(a, b, { stripMediaUrl = true, ignoreOrder = true } = {}) {
  if (a === b) return true;
  const left = canonicalCanvasJson(a, { stripMediaUrl, ignoreOrder });
  const right = canonicalCanvasJson(b, { stripMediaUrl, ignoreOrder });
  return Boolean(left && right && left === right);
}

function canvasTextEquals(a, b) {
  if (a === b) return true;
  const left = readCanvas(a), right = readCanvas(b);
  return Boolean(left && right && same(left, right));
}

function mergeRecord(base, local, remote) {
  const fields = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
  const entries = [];
  for (const key of fields) {
    const bv = Object.hasOwn(base, key) ? base[key] : undefined;
    const lv = Object.hasOwn(local, key) ? local[key] : undefined;
    const rv = Object.hasOwn(remote, key) ? remote[key] : undefined;
    if (!same(lv, rv) && !same(lv, bv) && !same(rv, bv)) return null;
    const value = same(lv, bv) ? rv : lv;
    if (value !== undefined) entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

function mergeList(base, local, remote) {
  const asMap = list => new Map(list.map(item => [item.id, item]));
  const a = asMap(base), l = asMap(local), r = asMap(remote);
  const ids = new Set([...r.keys(), ...l.keys()]);
  const merged = new Map();
  for (const id of ids) {
    const before = a.get(id), left = l.get(id), right = r.get(id);
    if (same(left, right) || same(right, before)) {
      if (left) merged.set(id, left);
    } else if (same(left, before)) {
      if (right) merged.set(id, right);
    } else {
      if (!before || !left || !right) return null;
      const joined = mergeRecord(before, left, right);
      if (!joined) return null;
      merged.set(id, joined);
    }
  }
  const shared = id => a.has(id) && l.has(id) && r.has(id) && merged.has(id);
  const aOrder = [...a.keys()].filter(shared), lOrder = [...l.keys()].filter(shared);
  const localReordered = !same(aOrder, lOrder);
  const order = localReordered ? new Set([...l.keys(), ...r.keys()]) : ids;
  return [...order].map(id => merged.get(id)).filter(Boolean);
}

function mergeCanvasJsonText(baseRaw, localRaw, remoteRaw) {
  const local = readCanvas(localRaw), remote = readCanvas(remoteRaw);
  if (!local || !remote) return null;
  if (same(local, remote)) return remoteRaw;
  const base = readCanvas(baseRaw);
  if (!base) return null;
  if (same(local, base)) return remoteRaw;
  if (same(remote, base)) return localRaw;
  const { nodes: baseNodes, edges: baseEdges, ...baseMeta } = base;
  const { nodes: localNodes, edges: localEdges, ...localMeta } = local;
  const { nodes: remoteNodes, edges: remoteEdges, ...remoteMeta } = remote;
  const baseIds = new Set(baseNodes.map(node => node.id));
  const replacesBoard = nodes => baseIds.size > 0 && nodes.length > 0 && !nodes.some(node => baseIds.has(node.id));
  if (replacesBoard(localNodes) || replacesBoard(remoteNodes)) return null;
  const nodes = mergeList(baseNodes, localNodes, remoteNodes);
  const edges = mergeList(baseEdges, localEdges, remoteEdges);
  const meta = mergeRecord(baseMeta, localMeta, remoteMeta);
  if (!nodes || !edges || !meta) return null;
  const nodeIds = new Set(nodes.map(node => node.id));
  if (edges.some(edge => !nodeIds.has(edge.fromNode) || !nodeIds.has(edge.toNode))) return null;
  return serialize({ ...meta, nodes, edges });
}

function retainCanvasMedia(text, ...snapshots) {
  const doc = readCanvas(text);
  if (!doc) return text;
  const references = new Map();
  for (const raw of snapshots) {
    for (const node of readCanvas(raw)?.nodes ?? []) {
      if (node.type === "file" && typeof node.fc_media_url === "string") references.set(node.id, node);
    }
  }
  let changed = false;
  for (const node of doc.nodes) {
    const source = references.get(node.id);
    if (node.type !== "file" || node.fc_media_url || !source || source.file !== node.file) continue;
    node.fc_media_url = source.fc_media_url;
    changed = true;
  }
  return changed ? serialize(doc) : text;
}

function describeCanvasNode(node) {
  if (!node || typeof node !== "object") return "Елемент";
  if (node.type === "group") {
    const label = String(node.label || "").trim();
    return label ? `Група «${label.slice(0, 64)}»` : "Група без назви";
  }
  if (node.type === "file") {
    const fileName = String(node.file || "").split("/").pop() || "Файл";
    return `Файл: ${fileName.slice(0, 64)}`;
  }
  if (node.type === "link") {
    const rawUrl = String(node.url || "").trim();
    try {
      const u = new URL(rawUrl);
      return `Посилання: ${(u.hostname + u.pathname).slice(0, 64)}`;
    } catch {
      return rawUrl ? `Посилання: ${rawUrl.slice(0, 64)}` : "Посилання";
    }
  }
  const firstLine = String(node.text || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").replace(/[*_`>\[\]]/g, "").trim())
    .find(Boolean);
  return firstLine ? firstLine.slice(0, 72) : "Текстова картка";
}

function summarizeCanvasDiff(localRaw, remoteRaw, baseRaw = null) {
  const local = readCanvas(localRaw);
  const remote = readCanvas(remoteRaw);
  if (!local || !remote) return null;
  const base = baseRaw ? readCanvas(baseRaw) : null;
  const baseNodes = new Map((base?.nodes || []).map((n) => [n.id, n]));
  const localNodes = new Map(local.nodes.map((n) => [n.id, n]));
  const remoteNodes = new Map(remote.nodes.map((n) => [n.id, n]));

  const localOnly = [];
  const remoteOnly = [];
  const changedBoth = [];

  for (const [id, node] of localNodes) {
    if (!remoteNodes.has(id)) {
      localOnly.push({
        id,
        type: node.type || "text",
        label: describeCanvasNode(node),
        removedRemotely: baseNodes.has(id),
      });
    }
  }
  for (const [id, node] of remoteNodes) {
    if (!localNodes.has(id)) {
      remoteOnly.push({
        id,
        type: node.type || "text",
        label: describeCanvasNode(node),
        removedLocally: baseNodes.has(id),
      });
    }
  }
  for (const [id, lNode] of localNodes) {
    const rNode = remoteNodes.get(id);
    if (!rNode || same(lNode, rNode)) continue;
    const geomFields = new Set(["x", "y", "width", "height"]);
    const allKeys = new Set([...Object.keys(lNode), ...Object.keys(rNode)]);
    let contentChanged = false;
    let movedOnly = true;
    for (const k of allKeys) {
      if (!same(lNode[k], rNode[k])) {
        if (!geomFields.has(k)) {
          contentChanged = true;
          movedOnly = false;
        }
      }
    }
    changedBoth.push({
      id,
      type: lNode.type || rNode.type || "text",
      localLabel: describeCanvasNode(lNode),
      remoteLabel: describeCanvasNode(rNode),
      contentChanged,
      movedOnly,
    });
  }

  const localEdgeIds = new Set(local.edges.map((e) => e.id));
  const remoteEdgeIds = new Set(remote.edges.map((e) => e.id));
  let addedLocal = 0;
  let addedRemote = 0;
  for (const id of localEdgeIds) if (!remoteEdgeIds.has(id)) addedLocal++;
  for (const id of remoteEdgeIds) if (!localEdgeIds.has(id)) addedRemote++;

  const canSmartMerge = Boolean(mergeCanvasBestEffort(baseRaw, localRaw, remoteRaw, { prefer: "local" }));
  return {
    localCount: local.nodes.length,
    remoteCount: remote.nodes.length,
    localOnly,
    remoteOnly,
    changedBoth,
    edgesDelta: {
      localCount: local.edges.length,
      remoteCount: remote.edges.length,
      addedLocal,
      addedRemote,
    },
    canSmartMerge,
  };
}

function mergeRecordBestEffort(base, local, remote, prefer = "local") {
  const b = base && typeof base === "object" ? base : null;
  const l = local && typeof local === "object" ? local : {};
  const r = remote && typeof remote === "object" ? remote : {};
  const fields = new Set([...(b ? Object.keys(b) : []), ...Object.keys(l), ...Object.keys(r)]);
  const entries = [];
  for (const key of fields) {
    const bv = b && Object.hasOwn(b, key) ? b[key] : undefined;
    const lv = Object.hasOwn(l, key) ? l[key] : undefined;
    const rv = Object.hasOwn(r, key) ? r[key] : undefined;
    let value;
    if (same(lv, rv)) value = lv;
    else if (b && same(lv, bv)) value = rv;
    else if (b && same(rv, bv)) value = lv;
    else value = prefer === "remote" ? (rv !== undefined ? rv : lv) : (lv !== undefined ? lv : rv);
    if (value !== undefined) entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

function mergeCanvasBestEffort(baseRaw, localRaw, remoteRaw, { prefer = "local" } = {}) {
  const strictMerged = mergeCanvasJsonText(baseRaw, localRaw, remoteRaw);
  if (strictMerged) return retainCanvasMedia(strictMerged, localRaw, remoteRaw);
  const local = readCanvas(localRaw);
  const remote = readCanvas(remoteRaw);
  if (!local || !remote) return null;
  if (same(local, remote)) return retainCanvasMedia(localRaw, remoteRaw);
  const base = baseRaw ? readCanvas(baseRaw) : null;

  const baseNodes = new Map((base?.nodes || []).map((n) => [n.id, n]));
  const localNodes = new Map(local.nodes.map((n) => [n.id, n]));
  const remoteNodes = new Map(remote.nodes.map((n) => [n.id, n]));
  const orderedIds = prefer === "remote"
    ? new Set([...remoteNodes.keys(), ...localNodes.keys()])
    : new Set([...localNodes.keys(), ...remoteNodes.keys()]);

  const mergedNodes = [];
  for (const id of orderedIds) {
    const bNode = baseNodes.get(id);
    const lNode = localNodes.get(id);
    const rNode = remoteNodes.get(id);
    if (lNode && rNode) {
      mergedNodes.push(mergeRecordBestEffort(bNode, lNode, rNode, prefer));
    } else if (lNode) {
      if (bNode && same(lNode, bNode)) continue;
      mergedNodes.push(lNode);
    } else if (rNode) {
      if (bNode && same(rNode, bNode)) continue;
      mergedNodes.push(rNode);
    }
  }

  const nodeIds = new Set(mergedNodes.map((n) => n.id));
  const baseEdges = new Map((base?.edges || []).map((e) => [e.id, e]));
  const localEdges = new Map(local.edges.map((e) => [e.id, e]));
  const remoteEdges = new Map(remote.edges.map((e) => [e.id, e]));
  const orderedEdgeIds = prefer === "remote"
    ? new Set([...remoteEdges.keys(), ...localEdges.keys()])
    : new Set([...localEdges.keys(), ...remoteEdges.keys()]);

  const mergedEdges = [];
  for (const id of orderedEdgeIds) {
    const bEdge = baseEdges.get(id);
    const lEdge = localEdges.get(id);
    const rEdge = remoteEdges.get(id);
    let chosen = null;
    if (lEdge && rEdge) chosen = mergeRecordBestEffort(bEdge, lEdge, rEdge, prefer);
    else if (lEdge && !(bEdge && same(lEdge, bEdge))) chosen = lEdge;
    else if (rEdge && !(bEdge && same(rEdge, bEdge))) chosen = rEdge;
    if (chosen && nodeIds.has(chosen.fromNode) && nodeIds.has(chosen.toNode)) {
      mergedEdges.push(chosen);
    }
  }

  const { nodes: _bn, edges: _be, ...baseMeta } = base || {};
  const { nodes: _ln, edges: _le, ...localMeta } = local;
  const { nodes: _rn, edges: _re, ...remoteMeta } = remote;
  const meta = mergeRecordBestEffort(base ? baseMeta : null, localMeta, remoteMeta, prefer);
  return retainCanvasMedia(serialize({ ...meta, nodes: mergedNodes, edges: mergedEdges }), localRaw, remoteRaw);
}

function checkCanvasMonotonicity(currentRaw, incomingRaw) {
  const cur = readCanvas(currentRaw);
  const inc = readCanvas(incomingRaw);
  if (!cur || !inc) {
    return {
      ok: false,
      parseError: true,
      shrunk: true,
      droppedNodes: [],
      droppedEdges: [],
      currentNodeCount: cur ? cur.nodes.length : 0,
      incomingNodeCount: inc ? inc.nodes.length : 0,
      currentEdgeCount: cur ? cur.edges.length : 0,
      incomingEdgeCount: inc ? inc.edges.length : 0,
    };
  }
  const incNodeIds = new Set(inc.nodes.map((n) => n.id));
  const incEdgeIds = new Set(inc.edges.map((e) => e.id));
  const droppedNodes = cur.nodes.filter((n) => !incNodeIds.has(n.id)).map((n) => n.id);
  const droppedEdges = cur.edges.filter((e) => !incEdgeIds.has(e.id)).map((e) => e.id);
  const shrunk = droppedNodes.length > 0 || droppedEdges.length > 0 || inc.nodes.length < cur.nodes.length;
  return {
    ok: !shrunk,
    parseError: false,
    shrunk,
    droppedNodes,
    droppedEdges,
    currentNodeCount: cur.nodes.length,
    incomingNodeCount: inc.nodes.length,
    currentEdgeCount: cur.edges.length,
    incomingEdgeCount: inc.edges.length,
  };
}

function shortDeterministicHash(input) {
  let h = 2166136261;
  const s = String(input || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function canvasNodeContentDiffers(a, b) {
  const fields = ["type", "text", "file", "url", "label", "subpath", "background"];
  for (const key of fields) {
    if (!same(a?.[key], b?.[key])) return true;
  }
  return false;
}

/**
 * Strictly additive union merge for Canvas files (INV-3 / INV-5):
 * Preserves 100% of local.nodes U remote.nodes and local.edges U remote.edges.
 * When the same node ID was edited differently on both sides, preserves local under its ID
 * and offsets the conflicting remote variant by +40px with a deterministic conflict ID.
 */
function mergeCanvasUnion(localRaw, remoteRaw) {
  const local = readCanvas(localRaw);
  const remote = readCanvas(remoteRaw);
  if (!local || !remote) return null;
  if (same(local, remote)) return retainCanvasMedia(localRaw, remoteRaw);

  const localNodes = new Map(local.nodes.map((n) => [n.id, n]));
  const remoteNodes = new Map(remote.nodes.map((n) => [n.id, n]));
  const usedIds = new Set([...localNodes.keys(), ...remoteNodes.keys()]);
  const mergedNodes = [];

  for (const lNode of local.nodes) {
    const rNode = remoteNodes.get(lNode.id);
    if (!rNode || same(lNode, rNode)) {
      mergedNodes.push(lNode);
      continue;
    }
    // Preserve local node (retaining remote fc_media_url if local lacks it)
    const keepLocal = (lNode.type === "file" && !lNode.fc_media_url && rNode.fc_media_url && lNode.file === rNode.file)
      ? { ...lNode, fc_media_url: rNode.fc_media_url }
      : lNode;
    mergedNodes.push(keepLocal);
    if (canvasNodeContentDiffers(lNode, rNode)) {
      let dupId = `${rNode.id}-conflict-${shortDeterministicHash(stableJson(rNode))}`;
      let seq = 1;
      while (usedIds.has(dupId)) dupId = `${rNode.id}-conflict-${seq++}`;
      usedIds.add(dupId);
      const offsetNode = {
        ...rNode,
        id: dupId,
        ...(typeof rNode.x === "number" ? { x: rNode.x + 40 } : {}),
        ...(typeof rNode.y === "number" ? { y: rNode.y + 40 } : {}),
      };
      mergedNodes.push(offsetNode);
    }
  }
  for (const rNode of remote.nodes) {
    if (!localNodes.has(rNode.id)) {
      mergedNodes.push(rNode);
    }
  }

  const nodeIds = new Set(mergedNodes.map((n) => n.id));
  const localEdges = new Map(local.edges.map((e) => [e.id, e]));
  const mergedEdges = [];
  for (const lEdge of local.edges) {
    if (nodeIds.has(lEdge.fromNode) && nodeIds.has(lEdge.toNode)) {
      mergedEdges.push(lEdge);
    }
  }
  for (const rEdge of remote.edges) {
    if (!localEdges.has(rEdge.id) && nodeIds.has(rEdge.fromNode) && nodeIds.has(rEdge.toNode)) {
      mergedEdges.push(rEdge);
    }
  }

  const { nodes: _ln, edges: _le, ...localMeta } = local;
  const { nodes: _rn, edges: _re, ...remoteMeta } = remote;
  const meta = { ...remoteMeta, ...localMeta };
  const mergedDoc = { ...meta, nodes: mergedNodes, edges: mergedEdges };
  let out = retainCanvasMedia(serialize(mergedDoc), localRaw, remoteRaw);
  if (utf8ByteLength(out) > MAX_CANVAS_BYTES) {
    out = JSON.stringify(mergedDoc) + "\n";
    if (utf8ByteLength(out) > MAX_CANVAS_BYTES) return null;
  }
  return out;
}

// v1.17.6 · #15 Canvas media relink (DaVinci Resolve style): the user picks ONE folder, every broken file node is
// matched by file name inside it. One match relinks; several are returned for the user to choose; none stays as is.
const relinkKey = name => String(name || "").normalize("NFC").toLowerCase();
const baseName = path => String(path || "").split("/").pop() || "";

function planCanvasMediaRelink(raw, { exists = () => false, candidates = [] } = {}) {
  const canvas = readCanvas(raw);
  if (!canvas) return { ok: false, reason: "invalid_canvas", relinked: [], ambiguous: [], missing: [], total: 0 };
  const byName = new Map();
  for (const path of new Set((Array.isArray(candidates) ? candidates : []).filter(p => typeof p === "string" && p))) {
    const key = relinkKey(baseName(path));
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(path);
  }
  const relinked = [], ambiguous = [], missing = [];
  for (const node of canvas.nodes) {
    if (node?.type !== "file" || typeof node.file !== "string" || !node.file || exists(node.file)) continue;
    const name = baseName(node.file);
    const matches = (byName.get(relinkKey(name)) || []).filter(p => p !== node.file).sort((a, b) => a.localeCompare(b, "uk"));
    if (matches.length === 1) relinked.push({ nodeId: node.id, from: node.file, to: matches[0], name });
    else if (matches.length > 1) ambiguous.push({ nodeId: node.id, from: node.file, name, options: matches });
    else missing.push({ nodeId: node.id, from: node.file, name });
  }
  return { ok: true, relinked, ambiguous, missing, total: relinked.length + ambiguous.length + missing.length };
}

function applyCanvasMediaRelink(raw, choices) {
  const canvas = readCanvas(raw);
  if (!canvas) return { text: raw, changed: 0 };
  const map = choices instanceof Map ? choices : new Map(Object.entries(choices || {}));
  let changed = 0;
  const nodes = canvas.nodes.map(node => {
    const to = node?.type === "file" ? map.get(node.id) : null;
    if (typeof to !== "string" || !to || to === node.file) return node;
    changed++;
    return { ...node, file: to };
  });
  if (!changed) return { text: raw, changed: 0 };
  const indent = /\n\t/.test(String(raw)) ? "\t" : 2;
  return { text: JSON.stringify({ ...canvas, nodes }, null, indent) + (String(raw).endsWith("\n") ? "\n" : ""), changed };
}

// v1.20.5 Canvas folder organizer: pure extraction, planning & safe path rewrite (zero I/O).
const EXTERNAL_OR_VIRTUAL_LINK_RE = /^(?:https?|obsidian|data|mailto|tel|user|item|event|m|drive):/i;
const CANVAS_REF_KIND_PRIORITY = { file: 0, "group-bg": 1, embed: 2, link: 3 };

function normalizeVaultPath(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.trim().replace(/\\/g, "/");
  while (s.startsWith("./")) s = s.slice(2);
  s = s.replace(/^\/+|\/+$/g, "");
  return s ? s.normalize("NFC") : "";
}

function resolveCanvasRelPath(raw, canvasDir = "") {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed) return null;
  if (!trimmed.startsWith("./") && !trimmed.startsWith("../")) {
    const norm = normalizeVaultPath(trimmed);
    return norm || null;
  }
  const baseParts = normalizeVaultPath(canvasDir).split("/").filter(Boolean);
  const stack = [...baseParts];
  for (const seg of trimmed.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (!stack.length) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.length ? stack.join("/").normalize("NFC") : null;
}

function extractCanvasFileRefs(raw) {
  const canvas = readCanvas(raw);
  if (!canvas) return null;
  const refs = [];
  for (const node of canvas.nodes) {
    if (!node || typeof node !== "object") continue;
    if (node.type === "file" && typeof node.file === "string" && node.file.trim()) {
      const target = node.file.trim();
      if (!EXTERNAL_OR_VIRTUAL_LINK_RE.test(target)) {
        refs.push({ kind: "file", syntax: "file", nodeId: node.id, raw: target });
      }
    } else if (node.type === "group" && typeof node.background === "string" && node.background.trim()) {
      const target = node.background.trim();
      if (!EXTERNAL_OR_VIRTUAL_LINK_RE.test(target)) {
        refs.push({ kind: "group-bg", syntax: "background", nodeId: node.id, raw: target });
      }
    } else if (node.type === "text" && typeof node.text === "string" && node.text) {
      const wikiRe = /(!?\[\[)([^\]|#\n]+)([^\]\n]*\]\])/g;
      for (const m of node.text.matchAll(wikiRe)) {
        const target = String(m[2] || "").trim();
        if (!target || target.startsWith("#") || EXTERNAL_OR_VIRTUAL_LINK_RE.test(target)) continue;
        refs.push({
          kind: m[1].startsWith("!") ? "embed" : "link",
          syntax: "wiki",
          nodeId: node.id,
          raw: target,
        });
      }
      const mdRe = /(!?\[[^\]]*\]\()(<[^>\n]+>|[^)\s]+)(?:[ \t]+(?:"[^"]*"|'[^']*'))?(\))/g;
      for (const m of node.text.matchAll(mdRe)) {
        let token = String(m[2] || "").trim();
        if (token.startsWith("<") && token.endsWith(">")) token = token.slice(1, -1).trim();
        const hashIdx = token.indexOf("#");
        if (hashIdx >= 0) token = token.slice(0, hashIdx).trim();
        if (!token || token.startsWith("#") || EXTERNAL_OR_VIRTUAL_LINK_RE.test(token)) continue;
        let decoded = token;
        try { decoded = decodeURIComponent(token); } catch {}
        if (!decoded || EXTERNAL_OR_VIRTUAL_LINK_RE.test(decoded)) continue;
        refs.push({
          kind: m[1].startsWith("!") ? "embed" : "link",
          syntax: "md",
          nodeId: node.id,
          raw: decoded,
        });
      }
    }
  }
  return refs;
}

function planCanvasFolderCollect(raw, {
  canvasPath = "",
  resolveFile = () => null,
  existingPathsInTarget = [],
  isBlocked = () => null,
  getRefCount = () => 0,
} = {}) {
  const refs = extractCanvasFileRefs(raw);
  const cleanCanvas = normalizeVaultPath(canvasPath);
  const targetDir = cleanCanvas.includes("/") ? cleanCanvas.slice(0, cleanCanvas.lastIndexOf("/")) : "";
  if (!refs) {
    return { ok: false, reason: "invalid_canvas", targetDir, movable: [], alreadyInFolder: [], blocked: [], missing: [] };
  }
  const canvasKey = relinkKey(cleanCanvas);
  const targetKey = relinkKey(targetDir);
  const resolvedByKey = new Map();
  const missingByKey = new Map();

  for (const ref of refs) {
    const resolvedRaw = resolveFile(ref.raw, ref);
    const resolved = normalizeVaultPath(typeof resolvedRaw === "string" ? resolvedRaw : "");
    if (!resolved) {
      const mKey = relinkKey(ref.raw);
      if (mKey && !missingByKey.has(mKey)) {
        missingByKey.set(mKey, { raw: ref.raw, name: baseName(ref.raw.replace(/\\/g, "/")) || ref.raw, kind: ref.kind });
      }
      continue;
    }
    const rKey = relinkKey(resolved);
    if (rKey === canvasKey) continue;
    const prev = resolvedByKey.get(rKey);
    if (!prev || (CANVAS_REF_KIND_PRIORITY[ref.kind] ?? 9) < (CANVAS_REF_KIND_PRIORITY[prev.kind] ?? 9)) {
      resolvedByKey.set(rKey, { from: resolved, kind: ref.kind });
    }
  }

  const occupiedKeys = new Set();
  for (const entry of Array.isArray(existingPathsInTarget) ? existingPathsInTarget : []) {
    const k = relinkKey(baseName(normalizeVaultPath(entry)));
    if (k) occupiedKeys.add(k);
  }

  const alreadyInFolder = [];
  const blocked = [];
  const tentative = [];
  const batchNameCounts = new Map();

  for (const item of resolvedByKey.values()) {
    const from = item.from;
    const name = baseName(from);
    const srcDir = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
    const srcDirKey = relinkKey(srcDir);
    if (srcDirKey === targetKey || (targetKey && srcDirKey.startsWith(targetKey + "/"))) {
      alreadyInFolder.push({ from, name, kind: item.kind });
      continue;
    }
    const reason = isBlocked(from, { kind: item.kind, name, srcDir, targetDir });
    if (reason) {
      blocked.push({ from, name, kind: item.kind, reason: String(reason) });
      continue;
    }
    const nameKey = relinkKey(name);
    if (!nameKey || occupiedKeys.has(nameKey)) {
      blocked.push({ from, name, kind: item.kind, reason: "collision_target" });
      continue;
    }
    batchNameCounts.set(nameKey, (batchNameCounts.get(nameKey) || 0) + 1);
    tentative.push({ from, name, nameKey, srcDir, kind: item.kind });
  }

  const movable = [];
  for (const item of tentative) {
    if ((batchNameCounts.get(item.nameKey) || 0) > 1) {
      blocked.push({ from: item.from, name: item.name, kind: item.kind, reason: "collision_batch" });
      continue;
    }
    const refCount = Math.max(0, Number(getRefCount(item.from)) || 0);
    const fromRoot = !item.srcDir;
    const to = targetDir ? `${targetDir}/${item.name}` : item.name;
    const defaultSelected = item.kind !== "link" && refCount === 0;
    movable.push({ from: item.from, to, name: item.name, srcDir: item.srcDir, kind: item.kind, fromRoot, refCount, defaultSelected });
  }

  movable.sort((a, b) => {
    if (a.fromRoot !== b.fromRoot) return a.fromRoot ? -1 : 1;
    if (a.defaultSelected !== b.defaultSelected) return a.defaultSelected ? -1 : 1;
    const pa = CANVAS_REF_KIND_PRIORITY[a.kind] ?? 9;
    const pb = CANVAS_REF_KIND_PRIORITY[b.kind] ?? 9;
    if (pa !== pb) return pa - pb;
    return a.name.localeCompare(b.name, "uk");
  });
  alreadyInFolder.sort((a, b) => a.from.localeCompare(b.from, "uk"));
  blocked.sort((a, b) => a.from.localeCompare(b.from, "uk"));
  const missing = [...missingByKey.values()].sort((a, b) => a.raw.localeCompare(b.raw, "uk"));

  return { ok: true, targetDir, movable, alreadyInFolder, blocked, missing };
}

function applyCanvasFileMoves(raw, movedEntries, { canvasDir = "", ambiguousBasenames = null } = {}) {
  const canvas = readCanvas(raw);
  if (!canvas) return { text: raw, changed: 0 };
  const entries = movedEntries instanceof Map
    ? [...movedEntries.entries()]
    : Array.isArray(movedEntries)
      ? movedEntries
      : Object.entries(movedEntries || {});
  const byKey = new Map();
  const byNoExt = new Map();
  for (const pair of entries) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const from = normalizeVaultPath(pair[0]);
    const to = normalizeVaultPath(pair[1]);
    if (!from || !to || from === to) continue;
    const record = { from, to, toNoExt: /\.md$/i.test(to) ? to.slice(0, -3) : to };
    byKey.set(relinkKey(from), record);
    if (/\.md$/i.test(from)) byNoExt.set(relinkKey(from.slice(0, -3)), record);
  }
  if (!byKey.size) return { text: raw, changed: 0 };

  const ambig = new Set();
  for (const item of ambiguousBasenames || []) {
    const k = relinkKey(item);
    if (k) ambig.add(k);
  }

  let changed = 0;
  const nodes = canvas.nodes.map((node) => {
    if (!node || typeof node !== "object") return node;
    if (node.type === "file" && typeof node.file === "string") {
      const hit = byKey.get(relinkKey(normalizeVaultPath(node.file)));
      if (hit && hit.to !== node.file) {
        changed++;
        return { ...node, file: hit.to };
      }
      return node;
    }
    if (node.type === "group" && typeof node.background === "string") {
      const hit = byKey.get(relinkKey(normalizeVaultPath(node.background)));
      if (hit && hit.to !== node.background) {
        changed++;
        return { ...node, background: hit.to };
      }
      return node;
    }
    if (node.type === "text" && typeof node.text === "string" && node.text) {
      let nodeChanged = false;
      let nextText = node.text.replace(/(!?\[\[)([^\]|#\n]+)([^\]\n]*\]\])/g, (full, open, rawTarget, close) => {
        const trimmed = String(rawTarget || "").trim();
        if (!trimmed || trimmed.startsWith("#") || EXTERNAL_OR_VIRTUAL_LINK_RE.test(trimmed)) return full;
        const hasSlash = trimmed.includes("/") || trimmed.includes("\\");
        const key = relinkKey(normalizeVaultPath(trimmed));
        const hit = byKey.get(key);
        if (hit && (hasSlash || ambig.has(relinkKey(baseName(hit.to))))) {
          if (hit.to !== trimmed) {
            nodeChanged = true;
            return `${open}${hit.to}${close}`;
          }
          return full;
        }
        const mdHit = byNoExt.get(key);
        if (mdHit && (hasSlash || ambig.has(relinkKey(baseName(mdHit.to))) || ambig.has(relinkKey(baseName(mdHit.toNoExt))))) {
          if (mdHit.toNoExt !== trimmed) {
            nodeChanged = true;
            return `${open}${mdHit.toNoExt}${close}`;
          }
        }
        return full;
      });
      nextText = nextText.replace(/(!?\[[^\]]*\]\()(<[^>\n]+>|[^)\s]+)([ \t]+(?:"[^"]*"|'[^']*'))?(\))/g, (full, open, rawToken, titlePart = "", close) => {
        const wrapped = rawToken.startsWith("<") && rawToken.endsWith(">");
        const body = wrapped ? rawToken.slice(1, -1) : rawToken;
        const hashIdx = body.indexOf("#");
        const pathPart = hashIdx >= 0 ? body.slice(0, hashIdx) : body;
        const fragment = hashIdx >= 0 ? body.slice(hashIdx) : "";
        if (!pathPart || EXTERNAL_OR_VIRTUAL_LINK_RE.test(pathPart)) return full;
        let decoded = pathPart;
        try { decoded = decodeURIComponent(pathPart); } catch {}
        const resolved = resolveCanvasRelPath(decoded, canvasDir);
        const direct = normalizeVaultPath(decoded);
        const hit = (resolved && byKey.get(relinkKey(resolved))) || byKey.get(relinkKey(direct));
        if (!hit) return full;
        const formatted = wrapped
          ? hit.to
          : (/[\s()]/.test(hit.to) || /%[0-9a-f]{2}/i.test(pathPart)
            ? encodeURI(hit.to).replace(/\(/g, "%28").replace(/\)/g, "%29")
            : hit.to);
        if (formatted === pathPart) return full;
        nodeChanged = true;
        return `${open}${wrapped ? `<${formatted}${fragment}>` : `${formatted}${fragment}`}${titlePart}${close}`;
      });
      if (nodeChanged) {
        changed++;
        return { ...node, text: nextText };
      }
    }
    return node;
  });

  if (!changed) return { text: raw, changed: 0 };
  const indent = /\r?\n\t/.test(String(raw)) ? "\t" : 2;
  return { text: JSON.stringify({ ...canvas, nodes }, null, indent) + (String(raw).endsWith("\n") ? "\n" : ""), changed };
}

module.exports = {
  MAX_CANVAS_BYTES,
  MAX_CANVAS_NODES,
  MAX_CANVAS_EDGES,
  STANDARD_CANVAS_NODE_TYPES,
  SAFE_CANVAS_NODE_TYPE_RE,
  validateCanvasDocument,
  readCanvas,
  sanitizeCanvasJson,
  canonicalCanvasJson,
  canvasContentEquals,
  canvasTextEquals,
  mergeCanvasJsonText,
  retainCanvasMedia,
  summarizeCanvasDiff,
  mergeCanvasBestEffort,
  checkCanvasMonotonicity,
  mergeCanvasUnion,
  planCanvasMediaRelink,
  applyCanvasMediaRelink,
  resolveCanvasRelPath,
  extractCanvasFileRefs,
  planCanvasFolderCollect,
  applyCanvasFileMoves,
};
