"use strict";

const {
  validateCanvasDocument,
  canvasTextEquals,
  canvasContentEquals,
  canonicalCanvasJson,
  sanitizeCanvasJson,
  mergeCanvasJsonText,
  readCanvas,
  retainCanvasMedia,
  summarizeCanvasDiff,
  mergeCanvasBestEffort,
  checkCanvasMonotonicity,
  mergeCanvasUnion,
  planCanvasMediaRelink,
  applyCanvasMediaRelink,
} = require("./canvas-sync.cjs");

const { validPath } = require("./sync-plan.cjs");
const { readPlatformNote, platformEditableTitle } = require("./platform-note.cjs");
const {
  upsertYamlProperties,
  isGoogleDocsMangledFrontmatter,
  isUnrepairableDocsFrontmatter,
  splitFrontmatter,
  driveViewUrl,
  siteVaultEditUrl,
  extractDriveIdFromMeta,
} = require("./yaml-properties.cjs");
const syncPaths = require("./sync/paths.cjs");
const syncTransport = require("./sync/transport.cjs");
const syncLeases = require("./sync/leases.cjs");
const syncVaultStateStore = require("./sync/vault-state-store.cjs");
const syncPlanner = require("./sync/planner.cjs");
const syncRootMigration = require("./sync/root-migration.cjs");
const syncSafeVaultIo = require("./sync/safe-vault-io.cjs");
const {
  foldPath,
  normalizeFolderHomoglyphKey,
  canonicalizeRelPath,
  OTHER_ROOT, otherRoot, otherPath, localListing, drivePayload, wirePath, rawListing, maskedMirror, inspectLocalOtherRoots,
  isReservedSystemPath: isReservedSystemPathBase,
  stripNestedFlightClubPrefix,
  classifyLocalVaultPath,
  isLegacyFlightClubSubtree,
  isLegacyRemoteFlightClubPath,
  formatArchiveRunStamp,
  flattenArchiveFileName,
  resolveArchiveBase,
} = syncPaths;
const { safeRandomUuid, createCancelToken, createTransport } = syncTransport;
const { createFileLeaseManager, createProgressTracker } = syncLeases;
const { createVaultStateStore } = syncVaultStateStore;
const { planDriveSync, evaluateSafetyGate } = syncPlanner;
const { detectLegacyRootState, planRootMigration, executeRootMigration } = syncRootMigration;
const { createSafeVaultIo } = syncSafeVaultIo;

function normalizeMdForAdoptCompare(rawText) {
  const norm = String(rawText || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const fm = splitFrontmatter(norm);
  if (!fm.hasFrontmatter) return norm.trimEnd();
  const kept = fm.yaml
    .split("\n")
    .filter((line) => !/^\s*(?:site_url|drive_url|drive_id|share_url)\s*:/i.test(line));
  if (kept.every((line) => !line.trim())) return fm.body.replace(/^\n+/, "").trimEnd();
  return `---\n${kept.join("\n")}\n---\n${fm.body}`.trimEnd();
}

function extractEmbeddedDriveIdFromText(rawText) {
  if (typeof rawText !== "string" || !rawText.trimStart().startsWith("---")) return null;
  const fm = splitFrontmatter(rawText);
  if (!fm.hasFrontmatter || !fm.yaml) return null;
  const meta = {
    drive_url: extractYamlScalar(rawText, "drive_url"),
    site_url: extractYamlScalar(rawText, "site_url"),
    drive_id: extractYamlScalar(rawText, "drive_id"),
  };
  const fid = extractDriveIdFromMeta(meta);
  return fid && ID.test(fid) ? fid : null;
}

function shouldUnescapeCalloutsOnPath(localPath) {
  return !/(?:^|\/)05 sop\/(?!SOP ДЛЯ НЕЙРОМЕРЕЖ)/i.test(String(localPath || ""));
}
const TEMPLATE_PATH_RE = /(?:^|\/)(?:(?:інше|інша|other)\/)?(?:Templates?|Шаблони)(?:\/|$)/iu;
const TEMPLATE_FILE_RE = /(?:^|\/)(?:template|шаблон)[\s_-]/iu;
function isTemplateFilePath(localPath) {
  const p = String(localPath || "");
  return TEMPLATE_PATH_RE.test(p) || TEMPLATE_FILE_RE.test(p);
}
const ID = /^[A-Za-z0-9_-]{3,200}$/;
const VERSION = /^\d{1,30}$/;
const SHA = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ROOT_LIMIT = 5000;
const NO_FILE = new Set(["folder", "shortcut", "google-native"]);
const TEXT_KINDS = new Set(["markdown", "canvas", "text"]);
const TEXT_EXTS = new Set(["md", "markdown", "canvas", "base", "txt", "yaml", "yml", "json", "csv"]);
const BINARY_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "avif", "svg", "pdf", "mp3", "wav", "ogg", "m4a"]);
const EXCLUDED = /\.(?:js|cjs|mjs|html?|css|exe|dll|ps1|bat|cmd|sh|lnk|desktop)$/i;
const RESERVED_LOCAL_ROOT = /^(?:(?:(?:інше|інша|other)\/)?(?:(?:00\s+)?(?:FlightClub Shared|FlightClub Platform|FlightClub Sync Archive)|00\s+FlightClub)(?=\/|$)|\.obsidian|\.trash|\.git|\.makemd|\.space)(?:\/|$)/iu;
const IGNORED_LOCAL_FILE = /(?:^|\/)(?:\.DS_Store|Thumbs\.db|desktop\.ini|~\$[^/]+|[^/]+\.(?:tmp|part|crdownload|bak))$/i;
const nfc = s => String(s || "").normalize("NFC");
const nfcKey = s => nfc(s).toLowerCase();

const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0);

function md5Hex(bytes) {
  const input = bytes instanceof Uint8Array
    ? bytes
    : bytes instanceof ArrayBuffer
      ? new Uint8Array(bytes)
      : new Uint8Array(bytes?.buffer || bytes || 0, bytes?.byteOffset || 0, bytes?.byteLength || 0);
  const bitLen = input.length * 8;
  const paddedLen = (((input.length + 8) >> 6) + 1) << 6;
  const msg = new Uint8Array(paddedLen);
  msg.set(input);
  msg[input.length] = 0x80;
  const view = new DataView(msg.buffer);
  view.setUint32(paddedLen - 8, bitLen >>> 0, true);
  view.setUint32(paddedLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const M = new Uint32Array(16);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let j = 0; j < 16; j++) M[j] = view.getUint32(offset + j * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) & 15;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) & 15;
      }
      const sum = (A + F + MD5_K[i] + M[g]) >>> 0;
      A = D;
      D = C;
      C = B;
      const s = MD5_SHIFTS[i];
      B = (B + ((sum << s) | (sum >>> (32 - s)))) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  let hex = "";
  for (const word of [a0, b0, c0, d0]) {
    for (let b = 0; b < 4; b++) {
      hex += ((word >>> (b * 8)) & 0xff).toString(16).padStart(2, "0");
    }
  }
  return hex;
}

function toBase64(bytes) {
  const view = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes.buffer || bytes, bytes.byteOffset || 0, bytes.byteLength);
  let out = "";
  for (let at = 0; at < view.length; at += 0x8000) out += String.fromCharCode(...view.subarray(at, at + 0x8000));
  return btoa(out);
}

function fromBase64(base64) {
  const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function extOf(path) {
  return String(path || "").match(/\.([^.]+)$/)?.[1]?.toLowerCase() || "";
}

function isTextKind(kind) {
  return TEXT_KINDS.has(kind);
}

function splitBaseYamlDocument(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const viewsIdx = lines.findIndex(line => /^views:\s*$/.test(line));
  if (viewsIdx < 0) return null;
  let endIdx = lines.length;
  for (let i = viewsIdx + 1; i < lines.length; i++) {
    if (/^[A-Za-z_][A-Za-z0-9_-]*:/.test(lines[i])) { endIdx = i; break; }
  }
  const header = lines.slice(0, viewsIdx + 1).join("\n");
  const footer = endIdx < lines.length ? lines.slice(endIdx).join("\n").replace(/\n+$/, "") : "";
  const bodyLines = lines.slice(viewsIdx + 1, endIdx);
  const rawBlocks = [];
  let current = null;
  for (const line of bodyLines) {
    if (/^  - /.test(line)) {
      if (current) rawBlocks.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) rawBlocks.push(current);
  const counts = new Map();
  const views = rawBlocks.map((blockLines, idx) => {
    while (blockLines.length > 1 && blockLines[blockLines.length - 1] === "") blockLines.pop();
    const blockText = blockLines.join("\n");
    const nameMatch = blockText.match(/^(?:  - |    )name:\s*(.+?)\s*$/m);
    const rawName = nameMatch ? nameMatch[1].replace(/^["']|["']$/g, "").trim() : `__idx_${idx}`;
    const seen = (counts.get(rawName) || 0) + 1;
    counts.set(rawName, seen);
    const key = seen === 1 ? rawName : `${rawName}#${seen}`;
    return { key, text: blockText };
  });
  return { header, views, footer };
}

function mergeBaseYamlText(baseRaw, localRaw, remoteRaw, { preferLocal = false } = {}) {
  const local = splitBaseYamlDocument(localRaw);
  const remote = splitBaseYamlDocument(remoteRaw);
  if (!local || !remote) return null;
  const base = splitBaseYamlDocument(baseRaw);

  let mergedHeader = remote.header;
  if (local.header === remote.header) mergedHeader = remote.header;
  else if (base && base.header === remote.header) mergedHeader = local.header;
  else if (base && base.header === local.header) mergedHeader = remote.header;
  else if (preferLocal) mergedHeader = local.header;

  let mergedFooter = remote.footer;
  if (local.footer === remote.footer) mergedFooter = remote.footer;
  else if (base && base.footer === remote.footer) mergedFooter = local.footer;
  else if (base && base.footer === local.footer) mergedFooter = remote.footer;
  else if (preferLocal && local.footer) mergedFooter = local.footer;

  const byKey = list => new Map(list.map(item => [item.key, item.text]));
  const bm = base ? byKey(base.views) : new Map();
  const lm = byKey(local.views);
  const out = [];
  const seen = new Set();

  for (const r of remote.views) {
    seen.add(r.key);
    const lText = lm.get(r.key);
    const bText = bm.get(r.key);
    if (lText === undefined) {
      if (base && bText !== undefined && bText === r.text) continue;
      out.push(r.text);
      continue;
    }
    if (lText === r.text) { out.push(r.text); continue; }
    if (base && bText !== undefined && bText === r.text) { out.push(lText); continue; }
    if (base && bText !== undefined && bText === lText) { out.push(r.text); continue; }
    out.push(preferLocal ? lText : r.text);
  }
  for (const l of local.views) {
    if (seen.has(l.key)) continue;
    const bText = bm.get(l.key);
    if (base && bText !== undefined && bText === l.text) continue;
    seen.add(l.key);
    out.push(l.text);
  }

  const parts = [mergedHeader];
  if (out.length) parts.push(out.join("\n"));
  if (mergedFooter) parts.push(mergedFooter);
  return parts.join("\n").replace(/\n*$/, "\n");
}

/**
 * Wave 63 P0 («Ком'юніті SOP 1.0»): two-way union merge for a Markdown conflict without a stored base.
 * Keeps every local line in order and inserts Drive-only lines where they sat between shared lines,
 * so text typed on this device can never be replaced by an older Drive copy. The local frontmatter wins
 * (it carries this device's binding props); a checkbox toggled on one side is not duplicated.
 * Returns null when the notes are too different to merge line by line in reasonable time.
 */
function mergeMarkdownUnion(localText, remoteText, { maxCells = 4_000_000 } = {}) {
  if (typeof localText !== "string" || typeof remoteText !== "string") return null;
  const split = text => {
    const m = /^---\n[\s\S]*?\n---(?:\n|$)/.exec(text);
    return m ? [m[0], text.slice(m[0].length)] : ["", text];
  };
  const [localFm, localBody] = split(localText.replace(/\r\n?/g, "\n"));
  const [remoteFm, remoteBody] = split(remoteText.replace(/\r\n?/g, "\n"));
  const a = localBody.split("\n"), b = remoteBody.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const am = a.slice(head, a.length - tail), bm = b.slice(head, b.length - tail);
  const n = am.length, m = bm.length;
  if ((n + 1) * (m + 1) > maxCells) return null;
  const key = line => line.replace(/^(\s*(?:[-*+]|\d+[.)]) )\[[^\]]\] /, "$1[ ] ").trimEnd();
  const ak = am.map(key), bk = bm.map(key);
  const width = m + 1, lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] = ak[i] === bk[j] ? lcs[(i + 1) * width + j + 1] + 1
        : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }
  const out = [];
  let i = 0, j = 0, gapA = [], gapB = [];
  const flush = () => {
    const seen = new Set(gapA.map(key));
    out.push(...gapA);
    for (const line of gapB) if (!seen.has(key(line)) || (key(line) === "" && line !== "")) out.push(line);
    gapA = []; gapB = [];
  };
  while (i < n || j < m) {
    if (i < n && j < m && ak[i] === bk[j]) {
      flush();
      out.push(am[i]); // local wording/checkbox state wins on shared lines
      i++; j++;
    } else if (j >= m || (i < n && lcs[(i + 1) * width + j] >= lcs[i * width + j + 1])) {
      gapA.push(am[i++]);
    } else {
      gapB.push(bm[j++]);
    }
  }
  flush();
  const body = [...a.slice(0, head), ...out, ...a.slice(a.length - tail)].join("\n");
  return (localFm || remoteFm) + body;
}

function statMeta(fileObj) {
  const mtime = fileObj?.stat?.mtime;
  const size = fileObj?.stat?.size;
  if (Number.isFinite(mtime) && Number.isFinite(size)) return { localMtime: mtime, localSize: size };
  return {};
}

function formatForExtension(path) {
  const ext = extOf(path);
  if (ext === "canvas") return "canvas";
  if (TEXT_EXTS.has(ext)) return "text";
  if (BINARY_EXTS.has(ext)) return "binary";
  return null;
}

const reasons = {
  ACCESS_DENIED: "FlightClub не підтвердив доступ до цього файлу або папки Drive. Звірте доступ у вкладці Drive.",
  WRITE_DENIED: "Вашому акаунту FlightClub бракує права публікувати зміни до цього файлу Drive. Локальну версію збережено.",
  AUTH_REQUIRED: "Підтвердьте підключення акаунта FlightClub.",
  ROOT_BINDING_REQUIRED: "На сайті ще не вибрано папку FlightClub Vault.",
  ROOT_BINDING_CHANGED: "Папку Vault змінено. Спочатку оновіть копію з Drive.",
  INVALID_ROOT: "Папку Vault переміщено на Google Drive. Спробуйте оновити синхронізацію ще раз або звірте прив’язку на сайті.",
  VAULT_FOLDER_INVALID: "Папку Vault не знайдено в дозволеному Shared Drive. Перевірте прив’язку на сайті.",
  INDEX_OR_ACCESS: "Drive повернув файли, але індекс або правила доступу приховали їх. Адміністратор має оновити індекс Drive.",
  REVISION_CONFLICT: "Файл у Drive змінився. Звірте версії перед публікацією.",
  FILE_ALREADY_EXISTS: "Файл з такою назвою вже існує у Google Drive.",
  ACCESS_CHANGED: "Права на файл змінилися під час синхронізації.",
  SYNC_CANCELLED: "Синхронізацію призупинено. Уже перевірені файли збережено.",
};

function syncError(code) {
  return Object.assign(new Error(reasons[code] ?? "Drive Vault тимчасово недоступний. Повторіть перевірку."), { code });
}

const SHA256_K_DC = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
function sha256JsFallback(bytes) {
  const src = bytes instanceof Uint8Array
    ? bytes
    : ArrayBuffer.isView(bytes)
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : new Uint8Array(bytes || 0);
  const bitLen = src.length * 8;
  const padLen = ((src.length + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(padLen);
  buf.set(src);
  buf[src.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(padLen - 4, bitLen >>> 0, false);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15], b = w[i - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K_DC[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(v => v.toString(16).padStart(8, "0")).join("");
}

// safeRandomUuid imported from ./sync/transport.cjs (WebView-safe RFC 4122 v4 UUID).

async function hashBytes(bytes) {
  try {
    if (typeof crypto !== "undefined" && crypto?.subtle?.digest) {
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    }
  } catch {
    // Fallback on mobile WebViews without crypto.subtle
  }
  return sha256JsFallback(bytes);
}

function copyable(file) {
  return file && ID.test(file.id) && !file.blocked && !file.ignored && !file.pathAmbiguous &&
    !NO_FILE.has(file.kind) && validPath(file.path) && !EXCLUDED.test(file.path);
}

function driveSource(listing, localRoot) {
  const name = listing.tree?.root?.name;
  return {
    name: typeof name === "string" ? name.trim().slice(0, 120) : "",
    bindingRevision: listing.bindingRevision,
    localRoot,
  };
}

const LEGACY_UUID_PREFIX = /^\([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\) /i;
const LEGACY_EVENT_NAME = /^event - \d{4}-\d{2}-\d{2} - .* \([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\)$/i;

function isLegacyPlatformFilename(path) {
  const stem = String(path ?? "").split("/").at(-1).replace(/\.md$/i, "");
  return UUID.test(stem) || LEGACY_UUID_PREFIX.test(stem) || LEGACY_EVENT_NAME.test(stem);
}

function normalizePlatformText(raw) {
  return String(raw ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

function prepareCanvasForCreate(decodedText) {
  if (typeof decodedText !== "string") return { text: decodedText, changed: false, emptyTransient: false, defer: false };
  // M4d FIX: NEVER fabricate {"nodes":[],"edges":[]} from a 0-byte / whitespace-only transient .canvas
  // during Obsidian's truncate-then-write save race — defer safely with retry instead!
  if (!decodedText.trim()) {
    return { text: decodedText, changed: false, emptyTransient: true, defer: true };
  }
  if (readCanvas(decodedText)) {
    return { text: decodedText, changed: false, emptyTransient: false, defer: false };
  }
  const sanitized = sanitizeCanvasJson(decodedText);
  if (sanitized && readCanvas(sanitized.text)) {
    return { text: sanitized.text, changed: sanitized.text !== decodedText, emptyTransient: false, defer: false };
  }
  return { text: decodedText, changed: false, emptyTransient: false, defer: false };
}

function isUnmodifiedLegacyPlatformNote(localContent, serverNote, { parseYaml, kind, id }) {
  if (typeof localContent !== "string" || !serverNote) return false;
  const normalized = normalizePlatformText(localContent);
  if (!normalized.trim()) return true;
  try {
    const parsed = readPlatformNote(normalized, { parseYaml, kind, id });
    if (kind === "item" && parsed.itemHidden !== null && parsed.itemHidden !== serverNote.itemHidden) return false;
    const norm = v => String(v ?? "").replace(/\r\n?/g, "\n").trim();
    if (kind === "user" && !norm(parsed.description)) return true;
    if (parsed.format >= 2) {
      return norm(parsed.heading) === norm(serverNote.heading)
        && norm(parsed.propertyTitle) === norm(serverNote.propertyTitle)
        && norm(parsed.description) === norm(serverNote.description);
    }
    return norm(parsed.heading) === norm(serverNote.heading) && norm(parsed.description) === norm(serverNote.description);
  } catch {
    return false;
  }
}

function extractSectionTableRows(markdown, headingTitle) {
  if (typeof markdown !== "string") return [];
  const norm = markdown.replace(/\r\n?/g, "\n");
  const escaped = headingTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|\\n)##\\s+${escaped}\\s*\\n([\\s\\S]*?)(?=\\n##\\s+|\\n<!--|$)`, "i");
  const match = re.exec(norm);
  if (!match) return [];
  const lines = match[1].split("\n").map(l => l.trim()).filter(l => l.startsWith("|") && l.endsWith("|"));
  if (lines.length <= 2) return [];
  return lines.slice(2);
}

function extractYamlScalar(markdown, key) {
  if (typeof markdown !== "string") return null;
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!fm) return null;
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`^\\s*["']?${escaped}["']?\\s*:\\s*(.*)$`, "m").exec(fm[1]);
  return m ? m[1].trim().replace(/^["']|["']$/g, "") : null;
}

const TRACKED_PLATFORM_PROPERTIES = {
  item: [
    ["item-name", "Назва"], ["item-status", "Статус"], ["item-holder", "Утримувач"],
    ["item-location", "Місце зберігання"], ["item-hub", "Осередок"], ["item-condition", "Стан"],
    ["item-category-name", "Категорія"], ["item-hidden", "Приховано"],
  ],
  event: [
    ["event-name", "Назва"], ["status-event", "Статус події"], ["event-start", "Початок"],
    ["event-end", "Завершення"], ["event-location", "Місце"], ["к-ть реєстрацій", "Реєстрації"],
  ],
  user: [["user-name", "Ім’я"], ["user-roles", "Ролі"], ["user-hub", "Осередок"]],
};

function splitUnescapedPipes(text) {
  const parts = [];
  let current = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      current += ch + text[i + 1];
      i++;
      continue;
    }
    if (ch === "|") {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

function updateTableCells(row) {
  return splitUnescapedPipes(row.slice(1, -1)).map(value => value.trim()
    .replace(/\\\|/g, "|")
    .replace(/\[\[[^\]|]+\|([^\]]+)\]\]/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\[\[([^\]]+)\]\]/g, "$1"));
}

function updatePropertyText(value) {
  if (Array.isArray(value)) return value.map(updatePropertyText).filter(Boolean).join(", ");
  if (value == null || typeof value === "object") return "";
  if (typeof value === "boolean") return value ? "Так" : "Ні";
  const states = { available: "Вільно", issued: "На руках", loaned: "На руках", repair: "У ремонті", lost: "Втрачено" };
  return (Object.hasOwn(states, value) ? states[value] : String(value)).slice(0, 160);
}

function summarizePlatformNoteUpdate(oldText, newText, kind = "item", parseYaml) {
  if (typeof oldText !== "string" || typeof newText !== "string" || oldText === newText) return null;
  const properties = markdown => {
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
    if (!frontmatter || typeof parseYaml !== "function") return null;
    try { return parseYaml(frontmatter[1]); } catch { return null; }
  };
  const previous = properties(oldText), next = properties(newText);
  const changes = [];
  for (const [key, label] of TRACKED_PLATFORM_PROPERTIES[kind] || []) {
    const before = updatePropertyText(previous ? previous[key] : extractYamlScalar(oldText, key));
    const after = updatePropertyText(next ? next[key] : extractYamlScalar(newText, key));
    if (before !== after) changes.push({ label, before, after });
  }

  const addedRows = heading => {
    const known = new Set(extractSectionTableRows(oldText, heading));
    return extractSectionTableRows(newText, heading).filter(row => !known.has(row));
  };
  const history = addedRows(kind === "event" ? "Історія змін" : "Історія");
  const reports = addedRows("Звіти");
  for (const row of history.slice(0, 6)) {
    const [date, action, detail, itemAction] = updateTableCells(row);
    const after = kind === "item" ? itemAction : [action, detail].filter(Boolean).join(" · ");
    if (after) changes.push({ label: date ? `Журнал · ${date}` : "Журнал", after });
  }
  for (const row of reports.slice(0, 4)) {
    const [date, , status] = updateTableCells(row);
    changes.push({ label: date ? `Звіт · ${date}` : "Звіт", after: status || "Додано до нотатки" });
  }

  const count = Math.max(1, history.length + reports.length || changes.length);
  const summary = changes.length
    ? changes.slice(0, 2).map(change => `${change.label}: ${change.after || "прибрано"}`).join(" · ")
    : "Оновлено на сайті";
  return { count, summary, kind, changes: changes.slice(0, 10) };
}

function platformNotePath(path, kind, localRoot = "") {
  if (!validPath(path) || !/\.md$/i.test(path)) return false;
  const bases = [
    "FlightClub Platform/",
    "інше/00 FlightClub Platform/",
    "00 FlightClub Platform/",
    "other/00 FlightClub Platform/",
    "00 FlightClub/",
    "інше/00 FlightClub/",
    "other/00 FlightClub/",
  ];
  const suffixes = kind === "item" ? ["Майно/", "Приховані/Майно/"]
    : [kind === "user" ? "Люди/" : "Події/"];
  const parent = bases.flatMap(b => suffixes.map(s => b + s));
  const matchesParent = candidate => parent.some(prefix => candidate.startsWith(prefix) && !candidate.slice(prefix.length).includes("/"));
  if (matchesParent(path)) return true;
  const root = canonicalizeRelPath(String(localRoot || ""));
  if (root) {
    const clean = canonicalizeRelPath(path);
    if (foldPath(clean).startsWith(foldPath(root) + "/")) {
      const rel = clean.slice(root.length + 1);
      if (matchesParent(rel)) return true;
    }
  }
  return false;
}

function platformBinding(path, frontmatter, baseline, localRoot = "") {
  if (!validPath(path) || !/\.md$/i.test(path)) return null;
  const kinds = ["item", "event", "user"];
  const storedKind = baseline?.kind === "platform" && kinds.includes(baseline.entity) ? baseline.entity : null;
  const kind = kinds.find(value => platformNotePath(path, value, localRoot)) ?? storedKind;
  if (!kind) return null;
  if (storedKind && storedKind !== kind) return { kind, id: null };
  const stored = storedKind && UUID.test(baseline.fileId) ? baseline.fileId : null;
  const stem = path.split("/").at(-1).slice(0, -3);
  const legacy = [stem, /^\(([^)]+)\) /.exec(stem)?.[1], / \(([^)]+)\)$/.exec(stem)?.[1]].find(value => UUID.test(value));
  const sameUuid = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
  if (frontmatter?.["fc-schema"] === 2) {
    const id = frontmatter["fc-id"];
    if (frontmatter["fc-kind"] !== kind || !UUID.test(id) || [stored, legacy].some(value => value && !sameUuid(value, id))) return { kind, id: null };
    return { kind, id };
  }
  const rawLink = kind === "item" ? frontmatter?.["item-link"] : kind === "event" ? frontmatter?.["event-link"] : frontmatter?.["user-link"];
  const linkMatch = typeof rawLink === "string"
    ? (kind === "item" ? /[?&]item=([0-9a-f-]{36})\b/i.exec(rawLink)
      : kind === "event" ? /[?&]e=([0-9a-f-]{36})\b/i.exec(rawLink)
      : /\/u\/([0-9a-f-]{36})\b/i.exec(rawLink))
    : null;
  const linkId = linkMatch?.[1] && UUID.test(linkMatch[1]) ? linkMatch[1] : null;
  if (linkId) {
    if ([stored, legacy].some(value => value && !sameUuid(value, linkId))) return { kind, id: null };
    return { kind, id: linkId };
  }
  return { kind, id: stored || legacy || null };
}

function createDriveClient({ app, requestUrl, origin, TFile, TFolder, getIdentity, remember, parseYaml, summarizeTextUpdate, getLocalRoot = () => "", leaseManager = null, transport = null, stateStore = null, planDriveSync: clientPlanDriveSync = null, safeVaultIo = null, onCanvasDiskUpdated = null, isStaleCanvasPush = null }) {
  const vault = app.vault;
  const safeIo = safeVaultIo || createSafeVaultIo({ app, TFile, TFolder });
  const isFileEntry = row => row instanceof TFile;
  const isReservedPath = (p, rootOverride) => isReservedSystemPathBase(p, rootOverride !== undefined ? rootOverride : getLocalRoot());
  const isPlatformNotePath = (p, kind) => platformNotePath(p, kind, getLocalRoot());
  const resolvePlatformBinding = (p, fm, base) => platformBinding(p, fm, base, getLocalRoot());
  const adaptListing = (input, opts = {}) =>
    localListing(input, vault.getAllLoadedFiles(), getLocalRoot(), { isFile: isFileEntry, ...opts });
  const localOtherPath = (path, opts = {}) => OTHER_ROOT.test(path)
    ? otherPath(path, otherRoot(vault.getAllLoadedFiles(), getLocalRoot(), { ignoreReserved: true, ignoreEmptyFolders: true, isFile: isFileEntry, ...opts }))
    : path;
  const activeLeaseManager = leaseManager || createFileLeaseManager();
  const conflictExistingIdsByRequestId = new Map();
  const wrappedRequestUrl = typeof requestUrl === "function"
    ? async (req) => {
      const res = await requestUrl(req);
      if (res && res.status === 409) {
        try {
          const payload = res.json;
          if (payload?.code === "FILE_ALREADY_EXISTS" && ID.test(String(payload?.existingFileId || ""))) {
            const parsedBody = typeof req?.body === "string" ? JSON.parse(req.body) : null;
            const rid = parsedBody?.requestId;
            if (rid) {
              conflictExistingIdsByRequestId.set(String(rid), String(payload.existingFileId));
              if (conflictExistingIdsByRequestId.size > 32) {
                const oldest = conflictExistingIdsByRequestId.keys().next().value;
                if (oldest) conflictExistingIdsByRequestId.delete(oldest);
              }
            }
          }
        } catch {}
      }
      return res;
    }
    : requestUrl;
  const activeTransport = transport || createTransport({ requestUrl: wrappedRequestUrl, origin, getIdentity });
  const archiveRootDir = () => resolveArchiveBase(app, getLocalRoot());
  const platformRootDir = () => {
    const root = canonicalizeRelPath(String(getLocalRoot() || ""));
    const prefix = root ? `${root}/` : "";
    // INV-5 / L-OBS-04 FIX: ANY non-empty localRoot (including "FlightClub") MUST stay inside `${prefix}`!
    const relCandidates = [
      "інше/00 FlightClub Platform",
      "00 FlightClub Platform",
      "інше/00 FlightClub",
      "00 FlightClub",
      "FlightClub Platform",
    ];
    try {
      if (prefix) {
        for (const rel of relCandidates) {
          const candidate = `${prefix}${rel}`;
          if (vault?.getAbstractFileByPath?.(candidate)) return candidate;
        }
        if (vault?.getAbstractFileByPath?.(`${prefix}інше`)) {
          return `${prefix}інше/00 FlightClub Platform`;
        }
        return `${prefix}FlightClub Platform`;
      }
      for (const candidate of relCandidates) {
        if (vault?.getAbstractFileByPath?.(candidate)) return candidate;
      }
      if (vault?.getAbstractFileByPath?.("інше")) {
        return "інше/00 FlightClub Platform";
      }
    } catch {}
    return prefix ? `${prefix}FlightClub Platform` : "FlightClub Platform";
  };
  const localizePlatformPath = (serverPath) => {
    const p = String(serverPath || "");
    if (!p.startsWith("FlightClub Platform/")) return p;
    const base = platformRootDir();
    return base === "FlightClub Platform" ? p : base + p.slice("FlightClub Platform".length);
  };
  const baseTextCache = new Map();
  const cacheBaseText = (fileId, path, text) => {
    if (!fileId || extOf(path) !== "base" || typeof text !== "string" || text.length > 262_144) return;
    baseTextCache.delete(fileId);
    baseTextCache.set(fileId, text);
    if (baseTextCache.size > 32) {
      const oldest = baseTextCache.keys().next().value;
      if (oldest) baseTextCache.delete(oldest);
    }
  };
  const canvasBaseCache = new Map();
  const cacheCanvasText = (fileId, path, text) => {
    if (!fileId || (path && extOf(path) !== "canvas") || typeof text !== "string" || text.length > 1_048_576) return;
    const norm = text.replace(/\r\n?/g, "\n");
    if (!readCanvas(norm)) return;
    canvasBaseCache.delete(fileId);
    canvasBaseCache.set(fileId, norm);
    if (canvasBaseCache.size > 24) {
      const oldest = canvasBaseCache.keys().next().value;
      if (oldest) canvasBaseCache.delete(oldest);
    }
  };
  const canvasCanonicalSha = async (text) => {
    if (typeof text !== "string") return null;
    const canon = canonicalCanvasJson(text, { stripMediaUrl: true, ignoreOrder: true });
    if (!canon) return null;
    return hashBytes(new TextEncoder().encode(canon));
  };
  const canvasMetaPatch = async (path, text) => {
    if (extOf(path) !== "canvas" || typeof text !== "string") return {};
    const sha = await canvasCanonicalSha(text);
    const parsed = readCanvas(text);
    return {
      ...(sha ? { canvasCanonicalSha256: sha } : {}),
      ...(parsed ? { committedNodeCount: parsed.nodes.length } : {}),
    };
  };
  const notifyCanvasDiskUpdated = (localPath, textOrBytes, meta = {}) => {
    if (typeof onCanvasDiskUpdated !== "function" || extOf(localPath) !== "canvas") return;
    try {
      const text = typeof textOrBytes === "string"
        ? textOrBytes
        : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          textOrBytes instanceof Uint8Array ? textOrBytes : new Uint8Array(textOrBytes),
        );
      onCanvasDiskUpdated(localPath, text, meta);
    } catch {}
  };
  const canSafelyShrinkCanvas = async (fileId, localNormText, known, isOpenOrDirty = false) => {
    if (isOpenOrDirty || !fileId || typeof localNormText !== "string") return false;
    if (activeLeaseManager.isLiveProtected(fileId)) return false;
    if (!known || !known.version || !known.sha256) return false;
    const localSha = await hashBytes(new TextEncoder().encode(localNormText));
    const matchesRawCommitted = localSha === known.sha256 || (known.remoteSha256 && localSha === known.remoteSha256);
    let matchesCanonCommitted = false;
    if (!matchesRawCommitted && known.canvasCanonicalSha256) {
      const canon = canonicalCanvasJson(localNormText, { stripMediaUrl: true, ignoreOrder: true });
      if (canon) {
        const canonSha = await hashBytes(new TextEncoder().encode(canon));
        matchesCanonCommitted = canonSha === known.canvasCanonicalSha256;
      }
    }
    if (!matchesRawCommitted && !matchesCanonCommitted) return false;
    const cachedBase = canvasBaseCache.get(fileId) ?? null;
    if (cachedBase && !canvasContentEquals(localNormText, cachedBase, { stripMediaUrl: true, ignoreOrder: true })) {
      return false;
    }
    return true;
  };
  const summarizeUpdate = (beforeBytes, afterBytes, path, kind) => {
    if (!summarizeTextUpdate || !/\.(?:md|markdown|txt)$/i.test(path) || !isTextKind(kind || "markdown")) return undefined;
    if ((beforeBytes && beforeBytes.byteLength > 512_000) || afterBytes.byteLength > 512_000) return undefined;
    try {
      const decoder = new TextDecoder("utf-8", { fatal: true });
      return summarizeTextUpdate(beforeBytes ? decoder.decode(beforeBytes) : "", decoder.decode(afterBytes));
    } catch {
      /* The file was saved; preview generation is optional. */
      return undefined;
    }
  };
  const sameIdentity = identity => {
    const current = getIdentity();
    if (!current || current.token !== identity.token || current.userId !== identity.userId) throw syncError("AUTH_REQUIRED");
  };
  async function call(identity, params, data, channel = "drive-device-v1", extraHeaders = {}, callOpts = {}) {
    return activeTransport.call(identity, params, data, {
      channel,
      extraHeaders,
      retries: Number.isInteger(callOpts?.retries) ? callOpts.retries : 0,
      ...(callOpts?.timeoutMs ? { timeoutMs: callOpts.timeoutMs } : {}),
      ...(callOpts?.cancelToken ? { cancelToken: callOpts.cancelToken } : {}),
      ...(callOpts?.priority ? { priority: true } : {}),
    });
  }

  async function manifest(identity, { shouldContinue = () => true, cancelToken = null, priority = false, timeoutMs, preferCanonicalOnLocalConflict = false } = {}) {
    return adaptListing(
      await activeTransport.manifest(identity, { shouldContinue, cancelToken, priority, timeoutMs }),
      { preferCanonicalOnLocalConflict },
    );
  }

  function importPrefix(loaded, remoteFiles, localPaths) {
    const preferred = getLocalRoot();
    if (preferred) {
      if (!validPath(nfc(preferred)) || RESERVED_LOCAL_ROOT.test(preferred)) throw syncError("REVISION_CONFLICT");
      return preferred;
    }
    // Modern letter-prefix Vault layout (A - ADMINISTRATIVE .. T - TECHNICAL) always lives at Obsidian Vault root "".
    const LETTER_DIR_RE = /^[A-Z]\s*-\s*[A-ZА-ЯІЇЄ&]/i;
    const remoteHasLetterRoot = remoteFiles.some(file => typeof file?.path === "string" && LETTER_DIR_RE.test(file.path));
    if (remoteHasLetterRoot) return "";
    const choices = [""];
    for (const entry of loaded) {
      if (choices.length > 64) break;
      if (entry instanceof TFolder && validPath(entry.path) && !RESERVED_LOCAL_ROOT.test(entry.path) && !OTHER_ROOT.test(entry.path)) {
        choices.push(entry.path);
      }
    }
    let best = "", bestScore = 0;
    for (const prefix of choices) {
      const start = prefix ? prefix + "/" : "";
      const score = remoteFiles.reduce((count, file) => count + Number(localPaths.has(start + file.path)), 0);
      if (score > bestScore || (score === bestScore && prefix.length < best.length)) {
        best = prefix;
        bestScore = score;
      }
    }
    return best;
  }

  async function preview() {
    const identity = getIdentity();
    if (!identity) throw syncError("AUTH_REQUIRED");
    const listing = await manifest(identity, { preferCanonicalOnLocalConflict: true });
    const rawFiles = listing.files.filter(copyable);
    const loaded = vault.getAllLoadedFiles();
    const localFilesList = loaded.filter(file => file instanceof TFile && !isReservedPath(file.path));
    const localPaths = new Set(localFilesList.map(file => nfc(file.path)));
    const prefix = importPrefix(loaded, rawFiles, localPaths);
    const files = rawFiles.filter(file => !isLegacyRemoteFlightClubPath(file.path, prefix, rawFiles));
    const start = prefix ? nfc(prefix) + "/" : "";
    const matches = files.filter(file => localPaths.has(start + nfc(file.path))).length;
    return { available: files.length, matches, partial: Boolean(listing.partial), canEdit: listing.canEdit === true,
      source: driveSource(listing, prefix) };
  }

  async function previewDesync({ lookup = () => undefined, entries = [], includePeople = false, pages = [], links = [], importPages = true } = {}) {
    const identity = getIdentity();
    if (!identity) throw syncError("AUTH_REQUIRED");
    const listing = await manifest(identity, { preferCanonicalOnLocalConflict: true });
    const rawRemoteFiles = listing.files.filter(copyable);
    const loaded = vault.getAllLoadedFiles();
    const tfiles = loaded.filter(file => file instanceof TFile);
    const diskPathByNfc = new Map(tfiles.filter(f => !isReservedPath(f.path)).map(f => [nfcKey(f.path), f.path]));
    const localPaths = new Set(tfiles.filter(file => !isReservedPath(file.path)).map(file => nfc(file.path)));
    const prefix = importPrefix(loaded, rawRemoteFiles, localPaths);
    const remoteFiles = rawRemoteFiles.filter(file => !isLegacyRemoteFlightClubPath(file.path, prefix, rawRemoteFiles));
    const start = prefix ? prefix + "/" : "";
    const startNfc = nfc(start);

    const trackedDriveById = new Map();
    for (const [path, row] of entries) {
      const pathNfc = nfc(path);
      if (pathNfc.startsWith(startNfc) && row?.userId === identity.userId && row.kind !== "platform" &&
          row.bindingRevision === listing.bindingRevision && (localPaths.has(pathNfc) || diskPathByNfc.has(nfcKey(path)))) {
        trackedDriveById.set(row.fileId, { path: diskPathByNfc.get(nfcKey(path)) || path, row });
      }
    }

    let matches = 0, driveMissing = 0, driveOutdated = 0, driveRenamed = 0, driveUntracked = 0, localStructureMoves = 0;
    const seenDrive = new Set();
    for (const file of remoteFiles) {
      if (seenDrive.has(file.id)) continue;
      seenDrive.add(file.id);
      const tracked = trackedDriveById.get(file.id);
      const directPath = startNfc + nfc(file.path);
      const diskMatchPath = diskPathByNfc.get(nfcKey(directPath)) || null;
      const localPath = tracked?.path ?? (localPaths.has(directPath) ? (diskMatchPath || directPath) : diskMatchPath);
      if (!localPath) {
        driveMissing++;
        continue;
      }
      matches++;
      const known = tracked?.row ?? lookup(localPath) ?? lookup(directPath);
      if (!known || known.userId !== identity.userId) driveUntracked++;
      else if (known.bindingRevision !== listing.bindingRevision || (file.revision?.version && known.version !== file.revision.version)) driveOutdated++;
      else if (known.sourcePath && nfc(known.sourcePath) !== nfc(file.path)) driveRenamed++;
      else if (nfcKey(localPath) !== nfcKey(directPath)) localStructureMoves++;
    }

    let platformLegacyNames = 0, platformLegacySchema = 0, platformUnboundOrOld = 0, platformOutdatedFiles = 0, platformMissing = 0, platformLocalTotal = 0;
    const localPlatformKeys = new Set();
    for (const file of tfiles) {
      const kind = ["item", "event", "user"].find(value => isPlatformNotePath(file.path, value));
      if (!kind) continue;
      platformLocalTotal++;
      const fm = app.metadataCache?.getFileCache?.(file)?.frontmatter;
      const baseline = lookup(file.path);
      const binding = resolvePlatformBinding(file.path, fm, baseline);
      if (binding?.id) localPlatformKeys.add(binding.kind + ":" + binding.id.toLowerCase());
      const legacyName = isLegacyPlatformFilename(file.path);
      if (legacyName) platformLegacyNames++;
      let legacySchema = false, unboundOrOld = false;
      if (kind !== "user") {
        const hasModernV3 = Boolean(binding?.id && Array.isArray(fm?.tags) && fm.tags.includes(kind) && fm?.["fc-schema"] !== 2);
        legacySchema = fm?.["fc-schema"] === 2 || !hasModernV3;
        unboundOrOld = !baseline || baseline.kind !== "platform" || baseline.userId !== identity.userId || (baseline.format ?? 1) < 2;
      } else {
        const hasModernV3User = Boolean(binding?.id && Array.isArray(fm?.tags) && (fm.tags.includes("person") || fm.tags.includes("user")) && fm?.["fc-schema"] !== 2);
        legacySchema = !hasModernV3User;
        unboundOrOld = !baseline || baseline.kind !== "platform" || baseline.userId !== identity.userId || (baseline.format ?? 1) < 3;
      }
      if (legacySchema) platformLegacySchema++;
      if (unboundOrOld) platformUnboundOrOld++;
      if (legacyName || legacySchema || unboundOrOld) platformOutdatedFiles++;
    }

    const legacyPlatformFolder = loaded.some(entry => entry instanceof TFolder && (
      entry.path === "FlightClub/Майно" || entry.path === "FlightClub/Події" || entry.path === "FlightClub/Люди"
    ));

    if (listing.canEdit === true) {
      try {
        for (const kind of includePeople ? ["item", "event", "user"] : ["item", "event"]) {
          let after;
          do {
            const page = await platformRequest(identity, { kind, ...(after ? { after } : {}) });
            if (!Array.isArray(page?.ids)) break;
            for (const id of page.ids) {
              if (!UUID.test(id)) continue;
              if (!localPlatformKeys.has(kind + ":" + id.toLowerCase())) platformMissing++;
            }
            after = page.next;
          } while (after && platformMissing < ROOT_LIMIT);
        }
      } catch { /* Platform listing may be mocked out or temporarily unreachable during preview. */ }
    }

    let pagesOutdated = 0, pagesMissing = 0;
    const linkList = Array.isArray(links) ? links : [...links];
    const linkedBySlug = new Map();
    for (const [, link] of linkList) {
      if (link?.slug) linkedBySlug.set(link.slug, link);
    }
    for (const p of Array.isArray(pages) ? pages : []) {
      if (!p?.slug) continue;
      const existing = linkedBySlug.get(p.slug);
      if (!existing) {
        if (importPages) pagesMissing++;
      } else if (p.updated_at && (!existing.version || p.updated_at > existing.version)) {
        pagesOutdated++;
      }
    }

    const totalIssues = driveMissing + driveOutdated + driveRenamed + driveUntracked
      + platformOutdatedFiles + platformMissing
      + pagesOutdated + pagesMissing;
    return {
      available: remoteFiles.length,
      matches,
      partial: Boolean(listing.partial),
      canEdit: listing.canEdit === true,
      rootId: typeof listing.rootId === "string" && ID.test(listing.rootId) ? listing.rootId : null,
      source: driveSource(listing, prefix),
      _listing: listing,
      desync: {
        hasDesync: totalIssues > 0,
        totalIssues,
        driveMissing,
        driveOutdated,
        driveRenamed,
        driveUntracked,
        localStructureMoves,
        platformLocalTotal,
        platformOutdatedFiles,
        platformLegacyNames,
        platformLegacySchema,
        platformUnboundOrOld,
        platformMissing,
        pagesOutdated,
        pagesMissing,
        legacyPlatformFolder,
      },
    };
  }

  async function pull({ lookup, entries = [], forget = () => {}, report, onEntry = () => {}, shouldContinue = () => true }) {
    const identity = getIdentity();
    if (!identity) throw syncError("AUTH_REQUIRED");
    const listing = await manifest(identity, { shouldContinue });
    const loaded = vault.getAllLoadedFiles();
    const distinct = new Map();
    for (const file of listing.files.filter(copyable)) {
      const key = JSON.stringify([file.id,file.path]);
      if (!distinct.has(key)) distinct.set(key,file);
    }
    const rawRemoteFiles = [...distinct.values()];
    const existingPaths = new Set(loaded.filter(file => file instanceof TFile && !isReservedPath(file.path)).map(file => file.path));
    const prefix = importPrefix(loaded, rawRemoteFiles, existingPaths);
    const remoteFiles = rawRemoteFiles.filter(file => !isLegacyRemoteFlightClubPath(file.path, prefix, rawRemoteFiles));
    const start = prefix ? prefix + "/" : "";
    const counts = { saved: 0, unchanged: 0, dirty: 0, conflicts: 0, skipped: 0, available: remoteFiles.length,
      partial: Boolean(listing.partial), canEdit: Boolean(listing.canEdit),
      rootId: typeof listing.rootId === "string" && ID.test(listing.rootId) ? listing.rootId : null,
      source: driveSource(listing, prefix) };
    const record = (status, file, path, reason) => {
      const counter = { saved: "saved", unchanged: "unchanged", dirty: "dirty", conflict: "conflicts", skipped: "skipped" }[status];
      counts[counter]++;
      onEntry({ channel: "drive", status, fileId: file.id, path, sourcePath: file.path,
        kind: file.kind, bindingRevision: listing.bindingRevision, reason });
    };
    const paths = new Map();
    const sourcePaths = new Map();
    for (const file of remoteFiles) {
      sourcePaths.set(file.id,(sourcePaths.get(file.id) || 0)+1);
      const key = file.path.normalize("NFC").toLowerCase();
      if (!paths.has(key)) paths.set(key, []);
      paths.get(key).push(file);
    }
    const files = [...paths.values()].flatMap(entries => {
      if (entries.length === 1 && sourcePaths.get(entries[0].id) === 1) return entries;
      for (const file of entries) record("conflict",file,(prefix ? prefix + "/" : "")+file.path,"ambiguous_path");
      return [];
    });
    const disk = new Map(loaded.map(file => [file.path.normalize("NFC").toLowerCase(), file.path]));
    const entryByNfcKey = new Map();
    for (const [ep, row] of entries) {
      const ek = nfcKey(ep);
      if (!entryByNfcKey.has(ek)) entryByNfcKey.set(ek, row);
    }
    const findLocalEntry = p => {
      if (!p) return null;
      const direct = vault.getAbstractFileByPath(p);
      if (direct) return direct;
      const mapped = disk.get(nfcKey(p));
      return mapped ? vault.getAbstractFileByPath(mapped) : null;
    };
    const lookupNfc = p => {
      if (!p) return lookup(p);
      const direct = lookup(p);
      if (direct !== undefined) return direct;
      const mapped = disk.get(nfcKey(p));
      if (mapped) {
        const viaDisk = lookup(mapped);
        if (viaDisk !== undefined) return viaDisk;
      }
      return entryByNfcKey.get(nfcKey(p));
    };
    const trackedPaths = new Map();
    for (const [path,row] of entries) {
      if (!path.startsWith(start) || row?.userId !== identity.userId || row.kind === "platform" || !existingPaths.has(path)) continue;
      const tracked = trackedPaths.get(row.fileId) || [];
      tracked.push(path);
      trackedPaths.set(row.fileId,tracked);
    }
    const dirs = new Map();
    function ensureFolder(path) {
      if (!path) return Promise.resolve();
      if (!dirs.has(path)) dirs.set(path, (async () => {
        await ensureFolder(path.split("/").slice(0, -1).join("/"));
        const existing = vault.getAbstractFileByPath(path);
        if (existing instanceof TFolder) return;
        if (existing || (disk.has(path.normalize("NFC").toLowerCase()) && disk.get(path.normalize("NFC").toLowerCase()) !== path)) {
          throw syncError("REVISION_CONFLICT");
        }
        sameIdentity(identity);
        await vault.createFolder(path);
        disk.set(path.normalize("NFC").toLowerCase(), path);
      })());
      return dirs.get(path);
    }

    let next = 0, finished = 0, fatal;
    report(0, files.length);
    await Promise.all(Array.from({ length: Math.min(3, files.length) }, async () => {
      while (!fatal && next < files.length && shouldContinue()) {
        const file = files[next++];
        const desiredPath = (prefix ? prefix + "/" : "") + file.path;
        const tracked = trackedPaths.get(file.id) || [];
        let path = desiredPath, moved = false;
        try {
          sameIdentity(identity);
          if (tracked.length > 1) { record("conflict",file,desiredPath,"duplicate_binding"); continue; }
          const previousPath = tracked[0];
          const previous = previousPath && lookup(previousPath);
          const existingTracked = previousPath && vault.getAbstractFileByPath(previousPath);
          const remoteMoved = existingTracked instanceof TFile && previous && previous.sourcePath !== file.path && previousPath !== desiredPath;
          if (!remoteMoved && existingTracked instanceof TFile) path = previousPath;
          if (!validPath(path)) { record("conflict",file,path,"path_collision"); continue; }
          const known = lookup(path);
          let existing = vault.getAbstractFileByPath(path);
          const localAlias = disk.get(path.normalize("NFC").toLowerCase());
          if ((localAlias && localAlias !== path && (!remoteMoved || localAlias !== previousPath)) || (existing && !(existing instanceof TFile))) { record("conflict",file,path,"path_collision"); continue; }
          if (remoteMoved && existing) { record("conflict",file,previousPath,"path_collision"); continue; }
          if (existing && known && (known.kind === "platform" || known.fileId !== file.id)) {
            record("conflict",file,path,"path_collision"); continue;
          }
          if (!remoteMoved && existing && known?.userId === identity.userId && known.fileId === file.id &&
            known.version === file.revision?.version) {
            const localHash = await hashBytes(await vault.readBinary(existing));
            sameIdentity(identity);
            remember(path, { ...known, bindingRevision: listing.bindingRevision, canEdit: Boolean(listing.canEdit) });
            if (localHash === known.sha256) record("unchanged",file,path);
            else record("dirty",file,path,"local_changes");
            continue;
          }
          const remote = await call(identity, { file: file.id, revision: listing.bindingRevision });
          if (fatal || !shouldContinue()) break;
          if (remote.file?.id !== file.id || remote.file?.path !== (file[wirePath] || file.path) || !VERSION.test(remote.revision?.version) ||
            !SHA.test(remote.sha256) || typeof remote.base64 !== "string" || remote.base64.length > 11_184_812) {
            record("skipped",file,path,"invalid_remote"); continue;
          }
          const data = Uint8Array.from(atob(remote.base64), char => char.charCodeAt(0)).buffer;
          if (await hashBytes(data) !== remote.sha256) { record("skipped",file,path,"integrity"); continue; }
          if (remoteMoved) {
            const localHash = await hashBytes(await vault.readBinary(existingTracked));
            if (localHash !== previous.sha256 || localHash !== remote.sha256 || ["markdown","canvas"].some(mode =>
              app.workspace.getLeavesOfType(mode).some(leaf => leaf.view?.file === existingTracked))) {
              record("conflict",file,previousPath,"remote_move"); continue;
            }
            await ensureFolder(path.split("/").slice(0,-1).join("/"));
            sameIdentity(identity);
            if (!shouldContinue()) break;
            if (previousPath.toLowerCase() === path.toLowerCase() ||
                vault.getAbstractFileByPath(previousPath) !== existingTracked || vault.getAbstractFileByPath(path) ||
                await hashBytes(await vault.readBinary(existingTracked)) !== previous.sha256) {
              record("conflict",file,previousPath,"remote_move"); continue;
            }
            sameIdentity(identity);
            if (!shouldContinue()) break;
            await vault.rename(existingTracked,path);
            disk.delete(previousPath.normalize("NFC").toLowerCase());
            disk.set(path.normalize("NFC").toLowerCase(),path);
            forget(previousPath);
            existing=existingTracked;
            moved=true;
          }
          if (existing) {
            const local = await vault.readBinary(existing);
            const localHash = await hashBytes(local);
            if (localHash !== remote.sha256) {
              const textFile = isTextKind(file.kind);
              const open = ["markdown", "canvas"].some(mode => app.workspace.getLeavesOfType(mode).some(leaf => leaf.view?.file === existing));
              if (!textFile || open || localHash !== known?.sha256 || known?.fileId !== file.id ||
                known?.userId !== identity.userId || typeof vault.process !== "function") {
                record("conflict",file,path,open ? "open_editor" : "local_changes"); continue;
              }
              const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
              const original = decode.decode(local), incoming = decode.decode(data);
              sameIdentity(identity);
              const pullWrite = await safeIo.safeVaultWrite(existing, incoming, {
                op: "pull",
                reason: "drive_pull",
                fileId: file.id,
                textFile: true,
                allowShrink: extOf(path) === "canvas" ? await canSafelyShrinkCanvas(file.id, original, known, open) : true,
                processFn: (current) => {
                  sameIdentity(identity);
                  if (!shouldContinue()) throw syncError("SYNC_CANCELLED");
                  if (existing.path !== path || current !== original) throw syncError("REVISION_CONFLICT");
                  return incoming;
                },
              });
              if (pullWrite?.blocked) {
                record("conflict", file, path, "canvas_monotonicity_blocked");
                continue;
              }
              notifyCanvasDiskUpdated(path, incoming, { fileId: file.id, version: remote.revision.version, prevDiskSha: localHash });
              record("saved",file,path);
            } else record(moved ? "saved" : "unchanged",file,path);
          } else {
            await ensureFolder(path.split("/").slice(0, -1).join("/"));
            sameIdentity(identity);
            if (!shouldContinue()) break;
            await vault.createBinary(path, data);
            disk.set(path.normalize("NFC").toLowerCase(), path);
            record("saved",file,path);
          }
          sameIdentity(identity);
          remember(path, {
            userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision, version: remote.revision.version,
            sha256: remote.sha256, kind: file.kind, canEdit: Boolean(listing.canEdit), sourcePath: file.path,
          });
        } catch (error) {
          if (error?.code === "AUTH_REQUIRED" || error?.code === "ROOT_BINDING_CHANGED") fatal = error;
          else if (error?.code === "REVISION_CONFLICT") record("conflict",file,path,"revision");
          else if (error?.code === "SYNC_CANCELLED") break;
          else record("skipped",file,path,error?.code || "unavailable");
        } finally { report(++finished, files.length); }
      }
    }));
    if (fatal) throw fatal;
    if (!shouldContinue()) throw syncError("SYNC_CANCELLED");
    for (const file of listing.files.filter(file => !copyable(file) && file?.kind !== "folder")) {
      record("skipped",file,(prefix ? prefix + "/" : "")+file.path,"unsupported");
    }
    return counts;
  }

  async function prepare(file, baseline, editorDraft) {
    if (!baseline?.canEdit || !["markdown", "canvas", "text", "binary", "platform"].includes(baseline.kind) || !(file instanceof TFile)) return null;
    const identity = getIdentity();
    if (!identity || identity.userId !== baseline.userId) return null;
    const bytes = baseline.kind === "platform" && typeof editorDraft === "string"
      ? new TextEncoder().encode(editorDraft) : await vault.readBinary(file);
    const sha256 = await hashBytes(bytes);
    sameIdentity(identity);
    if (sha256 === baseline.sha256) return null;
    if (baseline.kind === "binary") {
      if (bytes.byteLength > 8_388_608) throw syncError("CONTENT_LIMIT");
      return { sha256, base64: toBase64(bytes), format: "binary" };
    }
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { sha256, content, format: baseline.kind === "canvas" ? "canvas" : "text" };
  }

  async function publish(change, baseline, requestId, bindingRevision) {
    const identity = getIdentity();
    if (!identity || identity.userId !== baseline.userId || !baseline.canEdit) throw syncError("ACCESS_DENIED");
    const rev = bindingRevision || baseline.bindingRevision;
    if (change.format === "binary") {
      return call(identity, {}, {
        action: "update", fileId: baseline.fileId, bindingRevision: rev,
        expectedVersion: baseline.version, expectedSha256: baseline.sha256, requestId,
        base64: change.base64, format: "binary",
      }, "drive-device-v1", { "x-fc-binary": "1" });
    }
    return call(identity, {}, {
      fileId: baseline.fileId, bindingRevision: rev,
      expectedVersion: baseline.version, expectedSha256: baseline.sha256, requestId,
      content: change.content, format: change.format,
    });
  }

  async function platformRequest(identity, params, data) {
    return call(identity, params, data, "platform-device-v1");
  }

  function itemVisibility(page, note) {
    const visibility = page.itemVisibility;
    return page.kind === "item" && note.itemHidden !== null &&
      visibility?.hidden === note.itemHidden && typeof visibility.byBox === "boolean" &&
      Number.isInteger(visibility.revision) && visibility.revision >= 0 && visibility.revision <= 2_147_483_646
      ? visibility : null;
  }

  async function platformBaseline(userId, page, note, itemStatus = null) {
    const encoder = new TextEncoder();
    const visibility = itemVisibility(page, note);
    const normalizedContent = normalizePlatformText(page.content);
    return {
      userId, kind: "platform", entity: page.kind, fileId: page.id, version: page.revision, canEdit: page.kind !== "user",
      platformPath: page.path,
      sha256: await hashBytes(encoder.encode(normalizedContent)),
      detailsSha: await hashBytes(encoder.encode(note.details)),
      heading: note.heading,
      descriptionSha: await hashBytes(encoder.encode(note.description)),
      ...(page.kind === "item" ? {
        itemStatus: (extractYamlScalar(normalizedContent, "item-status") || itemStatus || "available").toLowerCase(),
        itemHolder: extractYamlScalar(normalizedContent, "item-holder") || null,
        itemHub: extractYamlScalar(normalizedContent, "item-hub") || null,
        itemCondition: extractYamlScalar(normalizedContent, "item-condition") || null,
        ...(visibility ? { itemVisibility: visibility } : {}),
      } : {}),
      ...(typeof page.syncState === "string" && SHA.test(page.syncState) ? { syncState: page.syncState } : {}),
      ...(note.format >= 2 ? {
        format: note.format, title: note.heading, propertyTitle: note.propertyTitle,
        propertiesSha: await hashBytes(encoder.encode(note.protectedProperties)),
      } : {}),
    };
  }

  async function visibilityDraft(content, baseline, remoteNote) {
    let local;
    try {
      local = readPlatformNote(content, { parseYaml, kind: "item", id: baseline.fileId });
    } catch {
      return null;
    }
    if (local.itemHidden === null || local.format !== baseline.format) return null;
    const encoder = new TextEncoder();
    const previousProperties = JSON.parse(local.protectedProperties);
    previousProperties["item-hidden"] = !local.itemHidden;
    const onlyPropertyChanged = await hashBytes(encoder.encode(JSON.stringify(previousProperties))) === baseline.propertiesSha;
    const previous = baseline.itemVisibility?.hidden ?? (onlyPropertyChanged ? !local.itemHidden : null);
    if (previous === null || previous === local.itemHidden) return null;
    const onlyVisibilityChanged = onlyPropertyChanged && local.heading === baseline.heading &&
      local.propertyTitle === baseline.propertyTitle && await hashBytes(encoder.encode(local.details)) === baseline.detailsSha &&
      (baseline.descriptionSha
        ? await hashBytes(encoder.encode(local.description)) === baseline.descriptionSha
        : local.description === remoteNote.description);
    return { hidden: local.itemHidden, onlyVisibilityChanged };
  }

  async function pullPlatform({
    lookup, entries, forget, report, onEntry = () => {}, includePeople = false, includePhotos = true,
    pushItemVisibility = false, shouldContinue = () => true,
  }) {
    const identity = getIdentity();
    if (!identity) throw syncError("AUTH_REQUIRED");
    const counts = { saved: 0, conflicts: 0, skipped: 0 };
    Object.defineProperty(counts, "photoSkipped", {
      value: 0,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    const platformKey = (k, idVal) => `${k}:${String(idVal || "").toLowerCase()}`;
    const sameUuid = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
    const oldPaths = new Map(), repeated = new Set(), allCopiesByKey = new Map();
    const addLocalCopy = (key, p) => {
      let list = allCopiesByKey.get(key);
      if (!list) { list = []; allCopiesByKey.set(key, list); }
      if (!list.some(item => nfcKey(item) === nfcKey(p))) list.push(p);
    };
    for (const [path, row] of entries) {
      if (row.userId !== identity.userId || row.kind !== "platform" || !vault.getAbstractFileByPath(path)) continue;
      const key = platformKey(row.entity, row.fileId);
      addLocalCopy(key, path);
      if (oldPaths.has(key) && nfcKey(oldPaths.get(key)) !== nfcKey(path)) repeated.add(key);
      oldPaths.set(key, path);
    }
    const unboundPaths = new Set();
    for (const file of vault.getAllLoadedFiles()) {
      if (!(file instanceof TFile)) continue;
      const kind = ["item", "event", "user"].find(value => isPlatformNotePath(file.path, value));
      if (!kind) continue;
      const frontmatter = app.metadataCache?.getFileCache(file)?.frontmatter;
      const binding = resolvePlatformBinding(file.path, frontmatter, lookup(file.path));
      if (!binding?.id) continue;
      const key = platformKey(binding.kind, binding.id);
      addLocalCopy(key, file.path);
      const previous = oldPaths.get(key);
      if (previous && nfcKey(previous) === nfcKey(file.path)) continue;
      if (previous) repeated.add(key);
      else {
        oldPaths.set(key, file.path);
        unboundPaths.add(file.path);
      }
    }
    const encoder = new TextEncoder(), dirs = new Map();
    const platformRunStamp = formatArchiveRunStamp();
    const usedPlatformArchiveKeys = new Set();
    function folder(path) {
      if (!path) return Promise.resolve();
      if (!dirs.has(path)) dirs.set(path, (async () => {
        await folder(path.split("/").slice(0, -1).join("/"));
        const existing = vault.getAbstractFileByPath(path);
        if (existing instanceof TFolder) return;
        if (existing) throw syncError("REVISION_CONFLICT");
        sameIdentity(identity);
        await vault.createFolder(path);
      })());
      return dirs.get(path);
    }
    async function archivePlatformConflictCopy(origPath, rawText) {
      const archiveBase = archiveRootDir();
      const baseFlat = flattenArchiveFileName(origPath || "note.md");
      const dotIdx = baseFlat.lastIndexOf(".");
      const hasExt = dotIdx > 0 && baseFlat.length - dotIdx <= 16;
      const stem = hasExt ? baseFlat.slice(0, dotIdx) : baseFlat;
      const ext = hasExt ? baseFlat.slice(dotIdx) : "";
      let backupPath = "";
      for (let suffix = 1; ; suffix++) {
        const fileName = suffix === 1 ? baseFlat : `${stem} - ${suffix}${ext}`;
        const candidate = `${archiveBase}/platform-conflicts/${platformRunStamp}/${fileName}`;
        const k = nfcKey(candidate);
        if (!usedPlatformArchiveKeys.has(k) && !vault.getAbstractFileByPath(candidate)) {
          usedPlatformArchiveKeys.add(k);
          backupPath = candidate;
          break;
        }
      }
      await folder(backupPath.split("/").slice(0, -1).join("/"));
      sameIdentity(identity);
      const bytes = encoder.encode(String(rawText ?? ""));
      if (typeof vault.createBinary === "function") {
        await vault.createBinary(backupPath, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      } else if (typeof vault.create === "function") {
        await vault.create(backupPath, String(rawText ?? ""));
      }
      return backupPath;
    }
    async function trashLocalPlatformFile(targetFile) {
      if (!(targetFile instanceof TFile)) return false;
      if (typeof vault.trash === "function" || typeof vault.delete === "function") {
        await safeIo.safeVaultDelete(targetFile, { reason: "platform_cleanup" });
        return true;
      }
      return false;
    }
    const ids = [];
    const seenIds = new Set(), photoDownloads = new Set(), remoteRevisions = new Map(), remoteItemStatuses = new Map();
    for (const kind of includePeople ? ["item", "event", "user"] : ["item", "event"]) {
      let after;
      do {
        if (!shouldContinue()) throw syncError("SYNC_CANCELLED");
        const page = await platformRequest(identity, { kind, ...(after ? { after } : {}) });
        if (!Array.isArray(page.ids) || page.ids.some(id => !UUID.test(id)) || (page.next && (!UUID.test(page.next) || (after && page.next <= after)))) {
          throw syncError("SYNC_UNAVAILABLE");
        }
        const pageRevs = page.revisions && typeof page.revisions === "object" ? page.revisions : null;
        const pageStatuses = kind === "item" && page.itemStatuses && typeof page.itemStatuses === "object" ? page.itemStatuses : null;
        for (const id of page.ids) {
          const key = platformKey(kind, id);
          if (seenIds.has(key)) continue;
          seenIds.add(key);
          ids.push({ id, kind });
          if (pageRevs && typeof pageRevs[id] === "string" && SHA.test(pageRevs[id])) {
            remoteRevisions.set(key, pageRevs[id]);
          }
          if (pageStatuses && typeof pageStatuses[id] === "string" && pageStatuses[id].trim()) {
            remoteItemStatuses.set(id.toLowerCase(), pageStatuses[id].trim().toLowerCase());
          }
        }
        after = page.next;
      } while (after && ids.length < ROOT_LIMIT);
    }
    let next = 0, finished = 0, fatal;
    report(0, ids.length);
    await Promise.all(Array.from({ length: Math.min(6, Math.max(1, ids.length)) }, async () => {
      while (!fatal && next < ids.length && shouldContinue()) {
        const { kind, id } = ids[next++];
        const key = platformKey(kind, id);
        let activityPath = oldPaths.get(key) || id;
        const record = (status, reason, details) => {
          counts[status === "conflict" ? "conflicts" : status]++;
          onEntry({ channel: "platform", status, fileId: id, entity: kind, path: activityPath, reason, ...details });
        };
        const recordPhotoSkip = (reason, details) => {
          Object.defineProperty(counts, "photoSkipped", {
            value: (counts.photoSkipped || 0) + 1,
            writable: true,
            enumerable: true,
            configurable: true,
          });
          onEntry({ channel: "platform", status: "skipped", fileId: id, entity: kind, path: activityPath, reason, ...details });
        };
        try {
          const expectedSyncState = remoteRevisions.get(key);
          const cachedPath = oldPaths.get(key);
          const cachedBase = cachedPath ? lookup(cachedPath) : null;
          if (
            expectedSyncState &&
            cachedPath &&
            !repeated.has(key) &&
            !unboundPaths.has(cachedPath) &&
            cachedBase?.userId === identity.userId &&
            cachedBase?.kind === "platform" &&
            cachedBase?.entity === kind &&
            sameUuid(cachedBase?.fileId, id) &&
            cachedBase?.format === 3 &&
            (!cachedBase.platformPath || cachedBase.platformPath === cachedPath) &&
            cachedBase?.syncState === expectedSyncState
          ) {
            const cachedFile = vault.getAbstractFileByPath(cachedPath);
            if (cachedFile instanceof TFile) {
              const rawBytes = await vault.readBinary(cachedFile);
              const cachedNormText = normalizePlatformText(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBytes));
              const cachedHash = await hashBytes(encoder.encode(cachedNormText));
              if (cachedHash === cachedBase.sha256) {
                const liveItemStatus = kind === "item" ? remoteItemStatuses.get(id.toLowerCase()) : null;
                if (liveItemStatus && cachedBase.itemStatus !== liveItemStatus) {
                  remember(cachedPath, { ...cachedBase, itemStatus: liveItemStatus });
                }
                record("saved", "unchanged");
                continue;
              }
            }
          }
          let { page } = await platformRequest(identity, { kind, id });
          if (typeof page?.path === "string") {
            page = { ...page, path: localizePlatformPath(page.path) };
            activityPath = page.path;
          }
          if (fatal || !shouldContinue()) break;
          if (!sameUuid(page?.id, id) || page.kind !== kind || !isPlatformNotePath(page.path, kind) || !SHA.test(page.revision)) {
            if (repeated.has(key)) { record("conflict", "duplicate_binding"); continue; }
            record("skipped", "invalid_remote"); continue;
          }
          let note = readPlatformNote(page.content, { parseYaml, kind, id });
          if (repeated.has(key)) {
            const copies = (allCopiesByKey.get(key) || []).filter(p => vault.getAbstractFileByPath(p) instanceof TFile);
            if (copies.length <= 1) {
              repeated.delete(key);
              if (copies.length === 1) oldPaths.set(key, copies[0]);
              else oldPaths.delete(key);
            } else {
              const canonicalPrefix = platformRootDir() + "/";
              const keepPath = copies.find(p => nfcKey(p) === nfcKey(page.path))
                || copies.find(p => p.startsWith(canonicalPrefix))
                || copies.find(p => !unboundPaths.has(p))
                || copies[0];
              const keepFile = vault.getAbstractFileByPath(keepPath);
              const keepNorm = keepFile instanceof TFile ? normalizePlatformText(await vault.read(keepFile)) : null;
              const serverNorm = normalizePlatformText(page.content);
              let stillRepeated = false;
              for (const dupPath of copies) {
                if (nfcKey(dupPath) === nfcKey(keepPath)) continue;
                const dupFile = vault.getAbstractFileByPath(dupPath);
                if (!(dupFile instanceof TFile)) {
                  forget(dupPath);
                  unboundPaths.delete(dupPath);
                  continue;
                }
                const dupRaw = await vault.read(dupFile);
                const dupNorm = normalizePlatformText(dupRaw);
                const dupHash = await hashBytes(encoder.encode(dupNorm));
                const dupBase = lookup(dupPath);
                const dupMatchesBase = Boolean(
                  dupBase?.userId === identity.userId &&
                  sameUuid(dupBase?.fileId, id) &&
                  dupBase?.sha256 === dupHash,
                );
                const dupSafeUnmodified = dupNorm === keepNorm ||
                  dupNorm === serverNorm ||
                  dupMatchesBase ||
                  isUnmodifiedLegacyPlatformNote(dupNorm, note, { parseYaml, kind, id });
                const dupIsNonCanonicalRoot = !dupPath.startsWith(canonicalPrefix) && keepPath.startsWith(canonicalPrefix);
                if (dupSafeUnmodified) {
                  const removed = await trashLocalPlatformFile(dupFile);
                  if (removed) {
                    forget(dupPath);
                    unboundPaths.delete(dupPath);
                  } else {
                    stillRepeated = true;
                  }
                } else if (kind === "user" || dupIsNonCanonicalRoot) {
                  await archivePlatformConflictCopy(dupPath, dupRaw);
                  const removed = await trashLocalPlatformFile(dupFile);
                  if (removed) {
                    forget(dupPath);
                    unboundPaths.delete(dupPath);
                  } else {
                    stillRepeated = true;
                  }
                } else {
                  stillRepeated = true;
                }
              }
              if (stillRepeated) {
                record("conflict", "duplicate_binding"); continue;
              }
              repeated.delete(key);
              oldPaths.set(key, keepPath);
            }
          }
          const previousPath = oldPaths.get(key);
          const previousBaseline = previousPath ? lookup(previousPath) : null;
          const boundFile = previousPath && vault.getAbstractFileByPath(previousPath);
          const remoteVisibility = itemVisibility(page, note);
          let acceptedVisibility = null;
          let nextBaseline = null;
          if (pushItemVisibility && remoteVisibility && boundFile instanceof TFile &&
            previousBaseline?.userId === identity.userId && previousBaseline?.kind === "platform" &&
            previousBaseline?.entity === "item" && previousBaseline?.canEdit && sameUuid(previousBaseline?.fileId, id)) {
            const content = await vault.read(boundFile);
            const draft = await visibilityDraft(content, previousBaseline, note);
            if (draft) {
              if (remoteVisibility.hidden !== draft.hidden) {
                if (!draft.hidden && remoteVisibility.byBox) {
                  record("conflict", "visibility_inherited", { path: previousPath }); continue;
                }
                const expected = previousBaseline.itemVisibility?.revision ?? remoteVisibility.revision;
                if (expected !== remoteVisibility.revision) {
                  record("conflict", "visibility_revision", { path: previousPath }); continue;
                }
                if (!shouldContinue()) break;
                if (boundFile.path !== previousPath || await vault.read(boundFile) !== content || lookup(previousPath) !== previousBaseline) {
                  record("conflict", "local_changes", { path: previousPath }); continue;
                }
                const receipt = await platformRequest(identity, {}, { action: "item-visibility", id, hidden: draft.hidden, expected });
                if (!shouldContinue()) break;
                ({ page } = await platformRequest(identity, { kind, id }));
                if (typeof page?.path === "string") {
                  page = { ...page, path: localizePlatformPath(page.path) };
                }
                if (!sameUuid(page?.id, id) || page.kind !== kind || !isPlatformNotePath(page.path, kind) || !SHA.test(page.revision)) {
                  record("skipped", "invalid_remote"); continue;
                }
                note = readPlatformNote(page.content, { parseYaml, kind, id });
                const confirmed = itemVisibility(page, note);
                if (confirmed?.hidden !== draft.hidden || confirmed.revision !== receipt.visibilityRevision) {
                  record("conflict", "visibility_revision", { path: previousPath }); continue;
                }
              }
              if (!shouldContinue()) break;
              sameIdentity(identity);
              activityPath = page.path;
              acceptedVisibility = { content, ...draft };
              nextBaseline = await platformBaseline(identity.userId, page, note, remoteItemStatuses.get(id.toLowerCase()));
              // Mixed drafts stay on disk. Advance the server baseline so they can still be published.
              if (!draft.onlyVisibilityChanged) remember(previousPath, nextBaseline);
            }
          }
          const canAutoReconcilePlatformNote = async (localRaw, serverNote, baselineRow, isUnbound) => {
            const localNorm = normalizePlatformText(localRaw);
            const serverNorm = normalizePlatformText(page.content);
            if (localNorm === serverNorm) return { ok: true, archive: false };
            if (!localNorm.trim()) return { ok: true, archive: false };
            const normStr = v => String(v ?? "").replace(/\r\n?/g, "\n").trim();
            let parsed = null;
            try {
              parsed = readPlatformNote(localNorm, { parseYaml, kind, id });
            } catch {
              const upperId = String(id || "").toUpperCase();
              if (upperId && upperId !== id && localNorm.includes(upperId)) {
                try {
                  parsed = readPlatformNote(localNorm, { parseYaml, kind, id: upperId });
                } catch {
                  parsed = null;
                }
              } else {
                parsed = null;
              }
            }
            if (kind === "user") {
              let hasUnexpectedUserEdit = false;
              if (!parsed) {
                hasUnexpectedUserEdit = true;
              } else {
                const localDesc = normStr(parsed.description);
                const serverDesc = normStr(serverNote.description);
                const descMatchesServer = !localDesc || localDesc === serverDesc;
                const descMatchesBase = baselineRow?.descriptionSha
                  ? await hashBytes(encoder.encode(parsed.description)) === baselineRow.descriptionSha
                  : false;
                if (!descMatchesServer && !descMatchesBase) hasUnexpectedUserEdit = true;
              }
              return { ok: true, archive: hasUnexpectedUserEdit };
            }
            if (!parsed) return { ok: false, archive: false };
            if (kind === "item" && parsed.itemHidden !== null && parsed.itemHidden !== serverNote.itemHidden) {
              const hiddenMatchesBase = baselineRow?.itemVisibility && parsed.itemHidden === baselineRow.itemVisibility.hidden;
              if (!hiddenMatchesBase) return { ok: false, archive: false };
            }
            const matchesServerEditable =
              normStr(parsed.heading) === normStr(serverNote.heading) &&
              (parsed.format < 2 || normStr(parsed.propertyTitle) === normStr(serverNote.propertyTitle)) &&
              normStr(parsed.description) === normStr(serverNote.description);
            if (matchesServerEditable) {
              return { ok: true, archive: false };
            }
            const hasMatchingBaseline = Boolean(
              baselineRow &&
              baselineRow.userId === identity.userId &&
              sameUuid(baselineRow.fileId, id),
            );
            if (hasMatchingBaseline) {
              const baseHeading = baselineRow.heading ?? baselineRow.title;
              const headingMatchesBase = baseHeading !== undefined && normStr(parsed.heading) === normStr(baseHeading);
              const propTitleMatchesBase = parsed.format < 2 || baselineRow.propertyTitle === undefined || normStr(parsed.propertyTitle) === normStr(baselineRow.propertyTitle);
              const descMatchesBase = baselineRow.descriptionSha
                ? await hashBytes(encoder.encode(parsed.description)) === baselineRow.descriptionSha
                : normStr(parsed.description) === normStr(serverNote.description);
              if (headingMatchesBase && propTitleMatchesBase && descMatchesBase) {
                return { ok: true, archive: false };
              }
            }
            if (isUnbound && parsed.format >= 2 && normStr(parsed.heading) === normStr(parsed.propertyTitle)) {
              const localDesc = normStr(parsed.description);
              const serverDesc = normStr(serverNote.description);
              if (!localDesc || localDesc === serverDesc) {
                return { ok: true, archive: normStr(parsed.heading) !== normStr(serverNote.heading) };
              }
            }
            return { ok: false, archive: false };
          };
          const path = page.path, parent = path.split("/").slice(0, -1).join("/");
          let file = vault.getAbstractFileByPath(path);
          const old = previousPath && previousPath !== path && vault.getAbstractFileByPath(previousPath);
          let oldText = null, oldReconcile = { ok: false, archive: false };
          if (old && old instanceof TFile) {
            oldText = await vault.read(old);
            oldReconcile = await canAutoReconcilePlatformNote(oldText, note, previousBaseline, unboundPaths.has(previousPath));
          }
          if (old && unboundPaths.has(previousPath) && !oldReconcile.ok) { record("conflict", "unbound_platform", { path: previousPath }); continue; }
          if (old && file) { record("conflict", "path_collision"); continue; }
          await folder(parent);
          const isEditingPlatformLeaf = target => app.workspace.getLeavesOfType("markdown")
            .some(leaf => leaf.view?.file === target && leaf.view?.dirty === true);
          let archivedDuringRename = false;
          if (old) {
            const sameVisibilityDraft = acceptedVisibility && old instanceof TFile && await vault.read(old) === acceptedVisibility.content;
            if (acceptedVisibility && !sameVisibilityDraft) remember(previousPath, nextBaseline);
            if (isEditingPlatformLeaf(old)) {
              record("conflict", "open_editor", { path: previousPath }); continue;
            }
            const safeVisibilityMove = sameVisibilityDraft && acceptedVisibility.onlyVisibilityChanged;
            const oldNormHash = old instanceof TFile ? await hashBytes(encoder.encode(normalizePlatformText(oldText))) : null;
            const oldMatchesBase = Boolean(previousBaseline?.sha256 && oldNormHash === previousBaseline.sha256);
            if (!(old instanceof TFile) || (!oldReconcile.ok && !safeVisibilityMove && (acceptedVisibility || !oldMatchesBase))) {
              record("conflict", "local_changes", { path: previousPath }); continue;
            }
            if (oldReconcile.ok && oldReconcile.archive) {
              await archivePlatformConflictCopy(previousPath, oldText);
              archivedDuringRename = true;
            }
            sameIdentity(identity);
            if (!shouldContinue()) break;
            const rename = app.fileManager?.renameFile?.bind(app.fileManager) ?? vault.rename.bind(vault);
            if (vault.getAbstractFileByPath(path)) { record("conflict", "path_collision", { path: previousPath }); continue; }
            await rename(old, path);
            if (previousBaseline) remember(path, previousBaseline);
            forget(previousPath);
            file = old;
          }
          nextBaseline ??= await platformBaseline(identity.userId, page, note, remoteItemStatuses.get(id.toLowerCase()));
          const { sha256 } = nextBaseline;
          let platformUpdateInfo = null;
          if (file) {
            if (!(file instanceof TFile)) { record("conflict", "path_collision"); continue; }
            const existing = await vault.read(file);
            if (acceptedVisibility && existing !== acceptedVisibility.content) remember(path, nextBaseline);
            const existingNorm = normalizePlatformText(existing);
            const hash = await hashBytes(encoder.encode(existingNorm));
            if (hash !== sha256) {
              if (isEditingPlatformLeaf(file)) {
                record("conflict", "open_editor"); continue;
              }
              const baseline = acceptedVisibility ? previousBaseline : (lookup(path) ?? previousBaseline);
              const safeBoundMatch = acceptedVisibility
                ? acceptedVisibility.onlyVisibilityChanged && existing === acceptedVisibility.content
                : baseline?.userId === identity.userId && sameUuid(baseline?.fileId, id) && baseline?.sha256 === hash;
              const reconcile = (!acceptedVisibility && !safeBoundMatch)
                ? await canAutoReconcilePlatformNote(existing, note, baseline, unboundPaths.has(path) || Boolean(old && unboundPaths.has(previousPath)))
                : { ok: false, archive: false };
              if ((!safeBoundMatch && !reconcile.ok) || typeof vault.process !== "function") {
                record("conflict", unboundPaths.has(path) ? "unbound_platform" : "local_changes"); continue;
              }
              if (reconcile.ok && reconcile.archive && !archivedDuringRename) {
                await archivePlatformConflictCopy(path, existing);
              }
              if (safeBoundMatch) {
                platformUpdateInfo = summarizePlatformNoteUpdate(existing, page.content, kind, parseYaml);
              }
              sameIdentity(identity);
              await safeIo.safeVaultWrite(file, page.content, {
                op: "platform_update",
                reason: "platform_sync",
                fileId: id,
                textFile: true,
                allowShrink: true,
                processFn: (current) => {
                  sameIdentity(identity);
                  if (!shouldContinue()) throw syncError("SYNC_CANCELLED");
                  if (file.path !== path || current !== existing) {
                    if (acceptedVisibility && file.path === path) remember(path, nextBaseline);
                    throw syncError("REVISION_CONFLICT");
                  }
                  return page.content;
                },
              });
            }
          } else {
            sameIdentity(identity);
            if (!shouldContinue()) break;
            await vault.create(path, page.content);
          }
          remember(path, nextBaseline);
          const photoJobs = (includePhotos ? page.photos || [] : []).filter(photo => {
            if (!UUID.test(photo.id) || !new RegExp("^" + photo.id + "\\.(?:png|jpe?g|webp|gif|avif)$", "i").test(photo.filename)) return false;
            const target = parent + "/assets/" + photo.filename;
            if (vault.getAbstractFileByPath(target) || photoDownloads.has(target)) return false;
            photoDownloads.add(target);
            return true;
          });
          if (photoJobs.length) {
            let pNext = 0;
            await Promise.all(Array.from({ length: Math.min(4, photoJobs.length) }, async () => {
              while (pNext < photoJobs.length && shouldContinue()) {
                const photo = photoJobs[pNext++];
                const target = parent + "/assets/" + photo.filename;
                const photoEntry = { photoId: photo.id, path: target };
                try {
                  const payload = await platformRequest(identity, { kind, id, photo: photo.id });
                  if (typeof payload.base64 !== "string" || payload.base64.length > 11_184_812) { recordPhotoSkip("photo_limit", photoEntry); continue; }
                  await folder(parent + "/assets");
                  sameIdentity(identity);
                  if (!shouldContinue()) break;
                  if (!vault.getAbstractFileByPath(target)) {
                    await vault.createBinary(target, Uint8Array.from(atob(payload.base64), char => char.charCodeAt(0)).buffer);
                  }
                } catch (error) {
                  if (error?.code === "AUTH_REQUIRED") throw error;
                  recordPhotoSkip("photo_unavailable", photoEntry);
                }
              }
            }));
          }
          if (platformUpdateInfo) {
            record("saved", "platform_updated", {
              actionCount: platformUpdateInfo.count,
              actionSummary: platformUpdateInfo.summary,
              actionDetails: platformUpdateInfo.changes,
            });
          } else {
            record("saved");
          }
        } catch (error) {
          if (error?.code === "AUTH_REQUIRED") fatal = error;
          else if (error?.code === "REVISION_CONFLICT") record("conflict", "revision");
          else if (error?.code === "ITEM_VISIBILITY_CONFLICT") record("conflict", "visibility_revision", { path: oldPaths.get(key) || activityPath });
          else if (error?.code === "SYNC_CANCELLED") break;
          else record("skipped", error?.code || "unavailable");
        } finally { report(++finished, ids.length); }
      }
    }));
    if (fatal) throw fatal;
    if (!shouldContinue()) throw syncError("SYNC_CANCELLED");
    sameIdentity(identity);
    // Prune unmodified local Platform item notes that were filtered out (consumables/box parts/hidden items).
    const activeItemCount = ids.filter(entry => entry.kind === "item").length;
    if (activeItemCount > 0 && ids.length < ROOT_LIMIT) {
      for (const [key, localPath] of oldPaths.entries()) {
        if (!key.startsWith("item:") || seenIds.has(key.toLowerCase())) continue;
        const row = lookup(localPath);
        if (!row || row.kind !== "platform" || row.entity !== "item" || row.userId !== identity.userId) continue;
        const existing = vault.getAbstractFileByPath(localPath);
        if (!(existing instanceof TFile)) {
          forget(localPath);
          continue;
        }
        try {
          const rawBytes = await vault.readBinary(existing);
          const curNorm = normalizePlatformText(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBytes));
          const curHash = await hashBytes(encoder.encode(curNorm));
          if (curHash !== row.sha256) continue;
          await safeIo.safeVaultDelete(existing, { reason: "platform_prune", fileId: row.fileId });
          forget(localPath);
        } catch {}
      }
    }
    return counts;
  }

  async function publishPlatform(change, baseline) {
    const identity = getIdentity();
    if (!identity || identity.userId !== baseline.userId) throw syncError("AUTH_REQUIRED");
    const note = readPlatformNote(change.content, { parseYaml, kind: baseline.entity, id: baseline.fileId });
    const encoder = new TextEncoder();
    if (note.format !== (baseline.format ?? 1) ||
      await hashBytes(encoder.encode(note.details)) !== baseline.detailsSha ||
      (note.format >= 2 && await hashBytes(encoder.encode(note.protectedProperties)) !== baseline.propertiesSha)) {
      throw new Error("На сайт можна відправити заголовок і опис. Відновіть згенерований блок із даними.");
    }
    const title = platformEditableTitle(note, baseline);
    const receipt = await platformRequest(identity, {}, {
      kind: baseline.entity, id: baseline.fileId, revision: baseline.version,
      title, description: note.description,
    });
    return {
      ...receipt,
      ...(note.format >= 2 ? { title, heading: note.heading, propertyTitle: note.propertyTitle } : {}),
      ...(baseline.itemVisibility ? { descriptionSha: await hashBytes(encoder.encode(note.description)) } : {}),
    };
  }
  const reviews = new Map();
  const failedCreates = new Map();
  const failedUpdates = new Map();
  let resolving = false;

  async function reviewRemote(identity, entry) {
    if (entry.channel === "platform") {
      if (!["item", "event", "user"].includes(entry.entity) || !UUID.test(entry.fileId)) throw syncError("ACCESS_DENIED");
      let { page } = await platformRequest(identity, { kind: entry.entity, id: entry.fileId });
      if (typeof page?.path === "string") {
        page = { ...page, path: localizePlatformPath(page.path) };
      }
      if (String(page?.id || "").toLowerCase() !== String(entry.fileId).toLowerCase() || page.kind !== entry.entity || !SHA.test(page.revision) ||
        typeof page.content !== "string" || page.content.length > 500_000) throw syncError("SYNC_UNAVAILABLE");
      if (!isPlatformNotePath(page.path, entry.entity)) throw syncError("SYNC_UNAVAILABLE");
      if (entry.photoId) {
        const photo = page.photos?.find(photo => photo.id === entry.photoId);
        if (!photo || !UUID.test(photo.id) || !new RegExp("^" + photo.id + "\\.(?:png|jpe?g|webp|gif|avif)$", "i").test(photo.filename) ||
          entry.path !== page.path.slice(0, page.path.lastIndexOf("/")) + "/assets/" + photo.filename) throw syncError("ACCESS_DENIED");
        const payload = await platformRequest(identity, { kind: entry.entity, id: entry.fileId, photo: photo.id });
        if (typeof payload.base64 !== "string" || payload.base64.length > 11_184_812) throw syncError("SYNC_UNAVAILABLE");
        const bytes = Uint8Array.from(atob(payload.base64), char => char.charCodeAt(0));
        return { bytes, text: null, sha256: await hashBytes(bytes), version: page.revision, baseline: { kind: "attachment", canEdit: false } };
      }
      if (!isPlatformNotePath(entry.path, entry.entity)) throw syncError("ACCESS_DENIED");
      const note = readPlatformNote(page.content, { parseYaml, kind: entry.entity, id: entry.fileId });
      const bytes = new TextEncoder().encode(page.content);
      const baseline = await platformBaseline(identity.userId, page, note);
      return { bytes, text: page.content, sha256: baseline.sha256, version: page.revision, baseline };
    }
    if (entry.channel !== "drive" || !ID.test(entry.fileId) || !UUID.test(entry.bindingRevision) ||
      !validPath(entry.sourcePath)) throw syncError("ACCESS_DENIED");
    const remote = await call(identity,{file:entry.fileId,revision:entry.bindingRevision});
    if (remote.file?.id !== entry.fileId || otherPath(remote.file?.path) !== otherPath(entry.sourcePath) ||
      !VERSION.test(remote.revision?.version) || !SHA.test(remote.sha256) ||
      typeof remote.base64 !== "string" || remote.base64.length > 11_184_812) throw syncError("SYNC_UNAVAILABLE");
    const bytes = Uint8Array.from(atob(remote.base64),char=>char.charCodeAt(0));
    if (await hashBytes(bytes) !== remote.sha256) throw syncError("SYNC_UNAVAILABLE");
    const textFile = isTextKind(remote.file.kind);
    const text = textFile ? new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes) : null;
    return {
      bytes,text,sha256:remote.sha256,version:remote.revision.version,
      baseline:{userId:identity.userId,kind:remote.file.kind,fileId:entry.fileId,bindingRevision:entry.bindingRevision,
        sourcePath:entry.sourcePath,version:remote.revision.version,sha256:remote.sha256,canEdit:false},
    };
  }

  async function inspect(entry, lookup) {
    const identity = getIdentity();
    if (!identity || !validPath(entry.path) || ["ambiguous_path","path_collision","duplicate_binding"].includes(entry.reason)) {
      throw new Error("Шлях неоднозначний. Звірте розташування файлів перед синхронізацією.");
    }
    const access = await call(identity,{},undefined,"device-v1");
    sameIdentity(identity);
    if (access.viewer?.userId !== identity.userId) throw syncError("AUTH_REQUIRED");
    const remote = await reviewRemote(identity,entry);
    const file = vault.getAbstractFileByPath(entry.path);
    if (file && !(file instanceof TFile)) throw syncError("REVISION_CONFLICT");
    const localBytes = file ? new Uint8Array(await vault.readBinary(file)) : new Uint8Array();
    if (localBytes.byteLength > 8_388_608) throw new Error("Локальний файл завеликий для порівняння.");
    const localText = remote.text === null ? null : new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(localBytes);
    const baseline = lookup(entry.path);
    let uploadError = null, localDraft = null, checkedBaseline = baseline;
    if (entry.channel === "platform" && !entry.photoId) {
      try {
        if (entry.entity === "user") throw new Error("Профілі редагуються на сайті.");
        const note = readPlatformNote(localText,{parseYaml,kind:entry.entity,id:entry.fileId});
        const detailsSha = await hashBytes(new TextEncoder().encode(note.details));
        const propertiesSha = await hashBytes(new TextEncoder().encode(note.protectedProperties));
        const tracked = baseline?.userId === identity.userId && baseline.fileId === entry.fileId &&
          baseline.entity === entry.entity && baseline.canEdit;
        if (tracked) {
          if (note.format !== (baseline.format ?? 1) || detailsSha !== baseline.detailsSha ||
              (note.format >= 2 && propertiesSha !== baseline.propertiesSha)) {
            throw new Error("У локальній копії змінено дані, які оновлює сайт. Передати можна назву й опис.");
          }
        } else {
          if (entry.reason !== "unbound_platform" || note.format < 2) {
            throw new Error("Публікація потребує прив’язки цієї нотатки. Порівняйте її з версією сайту.");
          }
          checkedBaseline = {...remote.baseline,format:note.format,detailsSha,propertiesSha};
        }
        localDraft = {title:platformEditableTitle(note,checkedBaseline),description:note.description,
          ...(note.format >= 2 ? {heading:note.heading,propertyTitle:note.propertyTitle} : {})};
      } catch (error) { uploadError = error.message; }
    }
    sameIdentity(identity);
    remote.baseline.canEdit = access.viewer?.canEdit === true && (entry.channel !== "platform" || entry.entity !== "user");
    const id = safeRandomUuid();
    const snapshot = {id,identity,entry:{...entry},file,localBytes,localText,localHash:await hashBytes(localBytes),
      remote,baseline:checkedBaseline,localDraft,requestId:safeRandomUuid()};
    if (reviews.size >= 8) reviews.delete(reviews.keys().next().value);
    reviews.set(id,snapshot);
    return {id,path:entry.path,kind:remote.baseline.kind,hasLocal:Boolean(file),
      local:localText,remote:remote.text,localBytes:localBytes.byteLength,remoteBytes:remote.bytes.byteLength,
      canUpload:Boolean(file && remote.text !== null && remote.baseline.canEdit && (entry.channel !== "platform" || localDraft)),
      canDownload:remote.text !== null || !file,
      uploadError,remoteVersion:remote.version};
  }

  async function reviewFolder(identity,path) {
    if (!path) return;
    if (!validPath(path)) throw syncError("ACCESS_DENIED");
    const parts = path.split("/");
    for (let index=1;index<=parts.length;index++) {
      const parent=parts.slice(0,index).join("/");
      const existing=vault.getAbstractFileByPath(parent);
      if (existing instanceof TFolder) continue;
      if (existing) throw syncError("REVISION_CONFLICT");
      sameIdentity(identity);
      await vault.createFolder(parent);
    }
  }

  function reviewEditorUnchanged(snapshot) {
    if (!snapshot.file) return true;
    for (const kind of ["markdown","canvas"]) {
      for (const leaf of app.workspace.getLeavesOfType(kind)) {
        if (leaf.view?.file !== snapshot.file) continue;
        if (kind === "canvas") return false;
        if (leaf.view.editor?.getValue && leaf.view.editor.getValue() !== snapshot.localText) return false;
      }
    }
    return true;
  }

  async function resolveReview(id,direction,options={}) {
    if (resolving) throw new Error("Зачекайте завершення поточної синхронізації.");
    const snapshot=reviews.get(id);
    if (!snapshot || !["download","upload","copy","merge"].includes(direction)) throw new Error("Порівняння застаріло. Відкрийте його знову.");
    const {identity,entry,remote,file}=snapshot;
    sameIdentity(identity);
    resolving=true;
    try {
      const latest=await reviewRemote(identity,entry);
      if (latest.version !== remote.version || latest.sha256 !== remote.sha256) throw syncError("REVISION_CONFLICT");
      const current=vault.getAbstractFileByPath(entry.path);
      if (current !== file || (file && await hashBytes(await vault.readBinary(file)) !== snapshot.localHash) ||
        vault.getAbstractFileByPath(entry.path) !== file || !reviewEditorUnchanged(snapshot)) {
        throw new Error("Локальна версія змінилася або має незбережені правки. Оновіть порівняння.");
      }
      sameIdentity(identity);
      if (direction === "copy") {
        const folder=archiveRootDir()+"/"+safeRandomUuid();
        await reviewFolder(identity,folder);
        sameIdentity(identity);
        const path=folder+"/"+entry.path.split("/").at(-1);
        await vault.createBinary(path,remote.bytes.buffer.slice(remote.bytes.byteOffset,remote.bytes.byteOffset+remote.bytes.byteLength));
        sameIdentity(identity);
        return {copied:true,path};
      }
      if (direction === "merge") {
        const mergedText = typeof options?.mergedText === "string" ? options.mergedText : null;
        if (!file || mergedText === null || remote.text === null || typeof vault.process !== "function") {
          throw new Error("Автоматичне об’єднання недоступне для цього файлу.");
        }
        const folder=archiveRootDir()+"/"+safeRandomUuid();
        await reviewFolder(identity,folder);
        sameIdentity(identity);
        const backup=folder+"/"+entry.path.split("/").at(-1);
        await vault.createBinary(backup,snapshot.localBytes.buffer.slice(snapshot.localBytes.byteOffset,snapshot.localBytes.byteOffset+snapshot.localBytes.byteLength));
        sameIdentity(identity);
        await safeIo.safeVaultWrite(file, mergedText, {
          op: "review_merge",
          reason: "resolve_review_merge",
          fileId: entry.fileId || null,
          textFile: true,
          allowShrink: true,
          processFn: (currentText) => {
            sameIdentity(identity);
            if (currentText !== snapshot.localText || !reviewEditorUnchanged(snapshot)) throw syncError("REVISION_CONFLICT");
            return mergedText;
          },
        });
        notifyCanvasDiskUpdated(entry.path, mergedText, { fileId: entry.fileId || null });
        const mergedBytes = new TextEncoder().encode(mergedText);
        const mergedHash = await hashBytes(mergedBytes);
        let uploaded = false;
        if (entry.channel !== "platform" && remote.baseline?.canEdit) {
          const response = await publish({
            content: mergedText,
            sha256: mergedHash,
            format: remote.baseline.kind === "canvas" ? "canvas" : "text",
          }, remote.baseline, safeRandomUuid());
          if (!response.stillCurrent || response.contentSha256 !== mergedHash || !VERSION.test(response.revision?.version)) {
            throw syncError("REVISION_CONFLICT");
          }
          sameIdentity(identity);
          remember(entry.path, { ...remote.baseline, version: response.revision.version, sha256: mergedHash, remoteSha256: mergedHash });
          uploaded = true;
        } else {
          sameIdentity(identity);
          remember(entry.path, { ...remote.baseline, sha256: mergedHash });
        }
        reviews.delete(id);
        return { merged: true, uploaded, path: entry.path, backup };
      }
      if (direction === "upload") {
        if (!file || remote.text === null || !remote.baseline.canEdit ||
          (entry.channel === "platform" && !snapshot.localDraft)) throw syncError("ACCESS_DENIED");
        const response=entry.channel === "platform"
          ? await platformRequest(identity,{},{
            kind:entry.entity,id:entry.fileId,revision:remote.version,
            title:snapshot.localDraft.title,description:snapshot.localDraft.description,
          })
          : await publish({content:snapshot.localText,sha256:snapshot.localHash,
            format:remote.baseline.kind === "canvas" ? "canvas" : "text"},remote.baseline,snapshot.requestId);
        if (entry.channel === "platform") {
          if (!SHA.test(response.revision)) throw syncError("SYNC_UNAVAILABLE");
          sameIdentity(identity);
          remember(entry.path,{...snapshot.baseline,...snapshot.localDraft,version:response.revision,sha256:snapshot.localHash});
        } else {
          if (!response.stillCurrent || response.contentSha256 !== snapshot.localHash || !VERSION.test(response.revision?.version)) throw syncError("REVISION_CONFLICT");
          sameIdentity(identity);
          remember(entry.path,{...remote.baseline,version:response.revision.version,sha256:snapshot.localHash});
        }
        reviews.delete(id);
        return {uploaded:true,path:entry.path};
      }
      if (file && (remote.text === null || typeof vault.process !== "function")) {
        throw new Error("Для цього формату збережіть окрему копію серверної версії.");
      }
      let backup=null;
      if (file) {
        const folder=archiveRootDir()+"/"+safeRandomUuid();
        await reviewFolder(identity,folder);
        sameIdentity(identity);
        backup=folder+"/"+entry.path.split("/").at(-1);
        await vault.createBinary(backup,snapshot.localBytes.buffer.slice(snapshot.localBytes.byteOffset,snapshot.localBytes.byteOffset+snapshot.localBytes.byteLength));
        sameIdentity(identity);
        await safeIo.safeVaultWrite(file, remote.text, {
          op: "review_download",
          reason: "resolve_review_download",
          fileId: entry.fileId || null,
          textFile: true,
          allowShrink: true,
          processFn: (current) => {
            sameIdentity(identity);
            if (current !== snapshot.localText || !reviewEditorUnchanged(snapshot)) throw syncError("REVISION_CONFLICT");
            return remote.text;
          },
        });
        notifyCanvasDiskUpdated(entry.path, remote.text, { fileId: entry.fileId || null });
      } else {
        await reviewFolder(identity,entry.path.split("/").slice(0,-1).join("/"));
        sameIdentity(identity);
        if (vault.getAbstractFileByPath(entry.path)) throw syncError("REVISION_CONFLICT");
        if (remote.text === null) {
          await vault.createBinary(entry.path,remote.bytes.buffer.slice(remote.bytes.byteOffset,remote.bytes.byteOffset+remote.bytes.byteLength));
        } else await vault.create(entry.path,remote.text);
      }
      sameIdentity(identity);
      if (!entry.photoId) remember(entry.path,{...remote.baseline,sha256:remote.sha256});
      reviews.delete(id);
      return {downloaded:true,path:entry.path,backup};
    } finally {resolving=false;}
  }

  const platformHistory = baseline => {
    const identity = getIdentity();
    if (!identity || identity.userId !== baseline.userId || !baseline.canEdit) throw syncError("ACCESS_DENIED");
    return platformRequest(identity, {kind:baseline.entity,id:baseline.fileId,history:"1"});
  };
  async function computeManifestSignature(listing) {
    if (!listing?.bindingRevision || !Array.isArray(listing.files)) return null;
    const rows = listing.files
      .filter(copyable)
      .map(f => `${f.id}:${f.revision?.version || ""}:${f.path}`)
      .sort();
    const raw = new TextEncoder().encode(
      `${listing.bindingRevision}|${listing.partial ? "p" : "c"}|${listing.canEdit ? "w" : "r"}|${rows.length}|${rows.join("\n")}`
    );
    return hashBytes(raw);
  }

  async function peekManifest() {
    const identity = getIdentity();
    if (!identity) throw syncError("AUTH_REQUIRED");
    const listing = await manifest(identity, { preferCanonicalOnLocalConflict: true });
    return {
      bindingRevision: listing.bindingRevision,
      partial: Boolean(listing.partial),
      canEdit: Boolean(listing.canEdit),
      fileCount: listing.files.filter(copyable).length,
      signature: await computeManifestSignature(listing),
      listing,
    };
  }

  async function sync({
    lookup, entries = [], forget = () => {}, report = () => {}, onEntry = () => {},
    shouldContinue = () => true, pendingDeletes = [], consumeDelete = () => {},
    pendingMoves = [], consumeMove = () => {}, isEditorDirty = () => false,
    isActivelyTyping = () => false,
    isActiveLiveFile = () => false,
    allowBulkTrash = false, pushLocal = true, getShareMeta = null,
    driveFolders = null, rememberFolder = () => {}, forgetFolder = () => {},
    pendingFolderOps = [], consumeFolderOp = () => {}, structureMode = "push",
    markInternalPath = () => {}, lastBindingRevision = null,
    lastSyncedRootId = null, lastSyncedBindingRevision = null,
    // v1.17.6: a tracked file that is missing locally and unchanged on Drive is a local delete whose event was
    // lost (suppressed during a push, or deleted while Obsidian was closed). It is handed back as a pending
    // delete for the structure prompt instead of being downloaded again.
    recordDelete = () => {},
    clearFailedCooldowns = false,
    prefetchedListing = null,
    cancelToken = null,
    vaultState = "NORMAL",
    safetyGatePolicy = null,
    allowSafetyOverride = false,
    leaseManager: syncLeaseManager = null,
    stateStore: syncStateStore = null,
    planDriveSync: syncPlanDriveSync = null,
    onSafetyGate = null,
    onProgress = null,
  } = {}) {
    const runCancel = cancelToken || createCancelToken();
    const leases = syncLeaseManager || activeLeaseManager;
    const activeStateStore = syncStateStore || stateStore;
    const activePlanDriveSync = typeof syncPlanDriveSync === "function"
      ? syncPlanDriveSync
      : (typeof clientPlanDriveSync === "function" ? clientPlanDriveSync : (...args) => syncPlanner.planDriveSync(...args));
    const isCancelled = () => runCancel.cancelled || !shouldContinue();
    const syncCall = async (idArg, params, data, channel = "drive-device-v1", extraHeaders = {}) => {
      const payload = channel === "drive-device-v1" && data?.path ? drivePayload(listing, data) : data;
      const response = await call(idArg, params, payload, channel, extraHeaders, { cancelToken: runCancel });
      if (payload === data || !response.file?.path) return response;
      return {...response, file:{...response.file, path:localOtherPath(response.file.path)}};
    };
    const bootstrapVault = vaultState === "FRESH" || vaultState === "COPIED_VAULT" || vaultState === "IDB_EVICTED";
    const runStamp = formatArchiveRunStamp();
    const usedArchiveKeys = new Set();
    if (clearFailedCooldowns) {
      for (const [failPath, meta] of failedCreates.entries()) {
        if (meta?.reason !== "oversized" && meta?.reason !== "platform_protected") {
          failedCreates.delete(failPath);
        }
      }
      failedUpdates.clear();
      activeTransport.clearAllQuarantines({ includePermanent: false });
    }
    if (vaultState === "EMPTIED_VAULT" && !allowSafetyOverride) {
      let baseCount = entries instanceof Map ? entries.size : (Array.isArray(entries) ? entries.length : 0);
      if (baseCount === 0 && activeStateStore && typeof activeStateStore.getAllEntries === "function") {
        try {
          const idbAll = await activeStateStore.getAllEntries();
          if (idbAll instanceof Map) baseCount = idbAll.size;
        } catch {}
      }
      const gate = syncPlanner.evaluateSafetyGate({}, {
        baseCount,
        localCount: 0,
        remoteCount: 0,
        vaultState,
        policy: { ...(safetyGatePolicy || {}), allowBulkTrash, allowSafetyOverride },
      });
      if (typeof onSafetyGate === "function") {
        try { onSafetyGate(gate); } catch {}
      }
      return {
        saved: 0, downloaded: 0, uploaded: 0, created: 0, movedLocal: 0, movedRemote: 0,
        foldersMovedRemote: 0, foldersCreatedRemote: 0, foldersTrashedRemote: 0,
        prunedEmptyFolders: 0, trashedRemote: 0, archivedConflicts: 0, archivedRemoteDelete: 0,
        migratedArchive: 0, cleanRemoteDelete: 0, duplicateLocalCopies: 0,
        unchanged: 0, fastSkipped: 0, dirty: 0, deferred: 0, conflicts: 0, skipped: 0,
        available: 0, partial: false, canEdit: false, volunteerScoped: false,
        bindingRevision: null, rootId: null, source: null, prefix: getLocalRoot() || "",
        backups: [], duplicateCopies: [], pendingStructure: { folderOps: [], fileMoves: [], total: 0 },
        cancelled: false, safetyGateBlocked: true, safetyGate: gate, quarantined: activeTransport.getQuarantined(),
      };
    }
    const encoder = new TextEncoder();
    const isMdPath = p => /\.(?:md|markdown)$/i.test(String(p || ""));
    function buildMdPatch(localPath, fileId) {
      const share = typeof getShareMeta === "function" ? getShareMeta(localPath, fileId) : null;
      const siteUrl = siteVaultEditUrl(origin, fileId);
      const driveUrl = driveViewUrl(fileId);
      return {
        ...(siteUrl ? { site_url: siteUrl } : {}),
        ...(driveUrl ? { drive_url: driveUrl } : {}),
        ...(share?.shareUrl ? { share_url: share.shareUrl } : {}),
        ...(Array.isArray(share?.roles) ? { roles: share.roles } : {}),
        ...(typeof share?.isPublic === "boolean" ? { public: share.isPublic } : {}),
      };
    }
    function applyMdProps(localPath, text, fileId, { fallbackText = null } = {}) {
      if (!isMdPath(localPath) || !ID.test(String(fileId || "")) || isTemplateFilePath(localPath)) {
        return { text, changed: false, healedFromGoogleDocs: false };
      }
      const unescapeBodyCallouts = shouldUnescapeCalloutsOnPath(localPath);
      const fm = splitFrontmatter(text);
      let fmParsed = typeof parseYaml === "function" ? null : undefined;
      if (fm.hasFrontmatter && fm.yaml.trim() && typeof parseYaml === "function") {
        try {
          const p = parseYaml(fm.yaml);
          if (p && typeof p === "object" && !Array.isArray(p)) fmParsed = p;
        } catch {}
      }
      const wasMangled = fm.hasFrontmatter && isGoogleDocsMangledFrontmatter(fm.yaml, fmParsed);
      const patch = buildMdPatch(localPath, fileId);
      const next = upsertYamlProperties(text, patch, { parseYaml, fallbackText, unescapeBodyCallouts });
      return {
        text: next,
        changed: next !== text,
        healedFromGoogleDocs: Boolean(wasMangled && next !== text),
      };
    }
    async function writeSyncedFile(localPath, bytesBuffer, textFile, fileId, { fallbackText = null, allowShrink = undefined, version = null, prevDiskSha = null, reason = "sync_write" } = {}) {
      if (textFile && isMdPath(localPath)) {
        const rawText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytesBuffer);
        const { text: nextText, healedFromGoogleDocs } = applyMdProps(localPath, rawText, fileId, { fallbackText });
        const nextBytes = encoder.encode(nextText);
        const fileObj = await writeLocalBytes(localPath, nextBytes.buffer.slice(nextBytes.byteOffset, nextBytes.byteOffset + nextBytes.byteLength), true, { fileId, reason, version, prevDiskSha, allowShrink: true });
        return {
          writtenBytes: nextBytes,
          writtenSha256: await hashBytes(nextBytes),
          fileObj,
          healedFromGoogleDocs,
          healedText: healedFromGoogleDocs ? nextText : null,
        };
      }
      const fileObj = await writeLocalBytes(localPath, bytesBuffer, textFile, { fileId, reason, version, prevDiskSha, allowShrink });
      let canvasCanonSha = null;
      let committedNodeCount = undefined;
      if (textFile && fileId && (extOf(localPath) === "base" || extOf(localPath) === "canvas")) {
        try {
          const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytesBuffer);
          if (extOf(localPath) === "base") cacheBaseText(fileId, localPath, decoded);
          else {
            cacheCanvasText(fileId, localPath, decoded);
            canvasCanonSha = await canvasCanonicalSha(decoded);
            const parsedDoc = readCanvas(decoded);
            if (parsedDoc) committedNodeCount = parsedDoc.nodes.length;
          }
        } catch {}
      }
      return {
        writtenBytes: bytesBuffer,
        writtenSha256: await hashBytes(bytesBuffer),
        fileObj,
        healedFromGoogleDocs: false,
        healedText: null,
        ...(canvasCanonSha ? { canvasCanonicalSha256: canvasCanonSha } : {}),
        ...(Number.isFinite(committedNodeCount) ? { committedNodeCount } : {}),
      };
    }
    // A Drive version already archived as unrepairable stays a conflict until Drive has a newer version.
    function docsYamlConflictPending(known, file) {
      return Boolean(known?.docsConflictVersion) && known.docsConflictVersion === String(file?.revision?.version ?? "");
    }
    async function archiveIfUnrepairableDocsMd(remote, file, localPath, fallbackText, known) {
      if (!isTextKind(file.kind) || !isMdPath(localPath)) return false;
      let remoteText = null;
      try {
        remoteText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(remote.data);
      } catch {
        return false;
      }
      if (!isUnrepairableDocsFrontmatter(remoteText, { fallbackText, parseYaml })) return false;
      const backup = await writeArchiveBackup(file.path, remote.data, "docs-yaml-conflict");
      // Keep the local baseline, but record the archived Drive version so the next sync does not download it again.
      if (known) remember(localPath, { ...known, docsConflictVersion: String(remote.revision?.version ?? file.revision?.version ?? "") });
      counts.conflicts++;
      counts.archivedConflicts++;
      counts.backups.push({ path: localPath, backupPath: backup, reason: "docs_yaml_corrupted_ambiguous" });
      emit("archived_conflict", file, localPath, { backupPath: backup, reason: "docs_yaml_corrupted_ambiguous" });
      return true;
    }
    async function tryAutoHealRemoteMd(remote, file, localPath, writtenSha256, healedText) {
      if (!healedText || !listing.canEdit || !pushLocal) {
        return { pushed: false, version: String(remote.revision.version), remoteSha256: remote.sha256 };
      }
      try {
        const res = await syncCall(identity, {}, {
          action: "update",
          fileId: file.id,
          bindingRevision: listing.bindingRevision,
          requestId: safeRandomUuid(),
          format: "text",
          expectedVersion: String(remote.revision.version),
          expectedSha256: remote.sha256,
          content: healedText,
        });
        return {
          pushed: true,
          version: String(res.revision?.version || remote.revision.version),
          remoteSha256: writtenSha256,
        };
      } catch {
        return { pushed: false, version: String(remote.revision.version), remoteSha256: remote.sha256 };
      }
    }
    async function ensureExistingMdProps(fileObj, localPath, localBytes, localHash, fileId) {
      if (!isMdPath(localPath)) return { sha256: localHash, bytes: localBytes, changed: false, healedFromGoogleDocs: false, text: null, fileObj };
      if (isEditorDirty(fileObj)) return { sha256: localHash, bytes: localBytes, changed: false, healedFromGoogleDocs: false, deferred: true, text: null, fileObj };
      let text;
      try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(localBytes); } catch { return { sha256: localHash, bytes: localBytes, changed: false, healedFromGoogleDocs: false, text: null, fileObj }; }
      const { text: nextText, changed, healedFromGoogleDocs } = applyMdProps(localPath, text, fileId);
      if (!changed) return { sha256: localHash, bytes: localBytes, changed: false, healedFromGoogleDocs: false, text, fileObj };
      const nextBytes = encoder.encode(nextText);
      const nextSha = await hashBytes(nextBytes);
      markInternalPath(localPath);
      await safeIo.safeVaultWrite(fileObj, nextText, {
        op: "props_update",
        reason: "ensure_md_props",
        fileId,
        textFile: true,
        allowShrink: true,
      });
      onEntry({ channel: "drive", status: "props_updated", fileId, path: localPath });
      return { sha256: nextSha, bytes: nextBytes, changed: true, healedFromGoogleDocs, text: nextText, fileObj: vault.getAbstractFileByPath(localPath) || fileObj };
    }
    const identity = getIdentity();
    if (!identity) throw syncError("AUTH_REQUIRED");
    const hasPrefetched = Boolean(
      prefetchedListing &&
      Array.isArray(prefetchedListing.files) &&
      UUID.test(String(prefetchedListing.bindingRevision || "")) &&
      ID.test(String(prefetchedListing.rootId || "")),
    );
    const rawRemoteListing = hasPrefetched
      ? (prefetchedListing[rawListing] || prefetchedListing)
      : await activeTransport.manifest(identity, { shouldContinue: () => !isCancelled(), cancelToken: runCancel });
    // Validate remote Drive alias uniqueness strictly BEFORE mutating anything locally.
    localListing(rawRemoteListing, [], "", { isFile: isFileEntry });

    // P0-2: Auto-reconcile local alias folders (other/ or інша/ alongside інше/) before adaptListing(),
    // so existing v1.20.0 teammates (who synced 02.12.26 with both інше/ and other/) upgrade seamlessly!
    let reconciledAliasMirrors = 0;
    let reconciledAliasMoved = 0;
    let reconciledAliasArchived = 0;
    const reconciledAliasBackups = [];
    {
      const prefClean = nfc(getLocalRoot() || "").replace(/^\/+|\/+$/g, "");
      const localOtherInfo = inspectLocalOtherRoots(vault.getAllLoadedFiles(), prefClean, { isFile: isFileEntry });
      if (localOtherInfo.secondaryRoots.length > 0 && localOtherInfo.canonical) {
        const canonicalRoot = localOtherInfo.canonical;
        const startPref = prefClean ? prefClean + "/" : "";
        const secondaryEntries = [];
        for (const secRoot of localOtherInfo.secondaryRoots) {
          for (const item of (localOtherInfo.aliasFilesByRoot.get(secRoot) || [])) {
            secondaryEntries.push({ secRoot, ...item });
          }
        }
        // Refuse to touch any secondary alias file that currently has an unsaved open editor buffer.
        for (const item of secondaryEntries) {
          if (item.row instanceof TFile && isEditorDirty(item.row)) {
            const where = prefClean ? " у вибраній папці" : "";
            throw Object.assign(new Error("Є кілька папок «інше»" + where +
              ". Збережіть відкриті нотатки та звірте other, інше та інша перед синхронізацією."), { code: "OTHER_ROOT_CONFLICT" });
          }
        }
        const remoteMd5ByCanonKey = new Map();
        for (const rf of (rawRemoteListing.files || [])) {
          if (!rf || rf.kind === "folder" || !rf.path) continue;
          const rPath = nfc(rf.path);
          if (!OTHER_ROOT.test(rPath)) continue;
          const md5Val = typeof rf.revision?.md5Checksum === "string" ? rf.revision.md5Checksum.toLowerCase() : "";
          if (!md5Val) continue;
          const canonRel = otherPath(rPath, canonicalRoot);
          if (!remoteMd5ByCanonKey.has(nfcKey(canonRel))) remoteMd5ByCanonKey.set(nfcKey(canonRel), md5Val);
        }
        const ensureReconcileFolder = async (folderPath) => {
          if (!folderPath) return;
          const parts = folderPath.split("/").filter(Boolean);
          let cur = "";
          for (const part of parts) {
            cur = cur ? `${cur}/${part}` : part;
            if (vault.getAbstractFileByPath(cur) instanceof TFolder) continue;
            sameIdentity(identity);
            markInternalPath(cur);
            try { await vault.createFolder(cur); } catch {}
          }
        };
        const trashReconcileEntry = async (entry) => {
          if (!entry) return;
          markInternalPath(entry.path);
          await safeIo.safeVaultDelete(entry, { reason: "other_alias_reconcile" });
        };
        const archiveDivergentAlias = async (aliasRel, bytesBuf) => {
          const archiveBase = archiveRootDir();
          const baseFlat = flattenArchiveFileName(aliasRel || "note.md");
          const dotIdx = baseFlat.lastIndexOf(".");
          const hasExt = dotIdx > 0 && baseFlat.length - dotIdx <= 16;
          const stem = hasExt ? baseFlat.slice(0, dotIdx) : baseFlat;
          const ext = hasExt ? baseFlat.slice(dotIdx) : "";
          let backupPath = "";
          for (let suffix = 1; ; suffix++) {
            const fileName = suffix === 1 ? baseFlat : `${stem} - ${suffix}${ext}`;
            const candidate = `${archiveBase}/other-alias/${runStamp}/${fileName}`;
            const key = candidate.normalize("NFC").toLowerCase();
            if (!usedArchiveKeys.has(key) && !vault.getAbstractFileByPath(candidate)) {
              usedArchiveKeys.add(key);
              backupPath = candidate;
              break;
            }
          }
          await ensureReconcileFolder(backupPath.split("/").slice(0, -1).join("/"));
          sameIdentity(identity);
          markInternalPath(backupPath);
          await vault.createBinary(backupPath, bytesBuf);
          return backupPath;
        };
        const diskByFold = new Map(vault.getAllLoadedFiles().map(f => [nfcKey(f.path), f]));
        const removedAliasPaths = new Set();
        for (const item of secondaryEntries) {
          runCancel.throwIfCancelled();
          if (!shouldContinue()) throw syncError("SYNC_CANCELLED");
          const aliasFile = item.row;
          if (!(aliasFile instanceof TFile)) continue;
          const tail = item.rel.slice(item.secRoot.length);
          const targetRel = canonicalRoot + tail;
          const targetPath = startPref + targetRel;
          const existingCanon = vault.getAbstractFileByPath(targetPath) || diskByFold.get(nfcKey(targetPath)) || null;
          if (existingCanon instanceof TFile) {
            const aliasBytes = await vault.readBinary(aliasFile);
            const aliasSha = await hashBytes(aliasBytes);
            const aliasMd5 = md5Hex(aliasBytes);
            const canonBytes = await vault.readBinary(existingCanon);
            const canonSha = await hashBytes(canonBytes);
            const canonMd5 = md5Hex(canonBytes);
            let equivalent = aliasSha === canonSha || aliasMd5 === canonMd5;
            if (!equivalent && isMdPath(aliasFile.path)) {
              try {
                const aTxt = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(aliasBytes);
                const cTxt = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(canonBytes);
                if (normalizeMdForAdoptCompare(aTxt) === normalizeMdForAdoptCompare(cTxt)) equivalent = true;
              } catch {}
            }
            if (!equivalent && aliasMd5 && remoteMd5ByCanonKey.get(nfcKey(targetRel)) === aliasMd5) {
              equivalent = true;
            }
            if (equivalent) {
              await trashReconcileEntry(aliasFile);
              forget(aliasFile.path);
              removedAliasPaths.add(aliasFile.path);
              reconciledAliasMirrors++;
            } else {
              const backupPath = await archiveDivergentAlias(item.rel, aliasBytes);
              await trashReconcileEntry(aliasFile);
              forget(aliasFile.path);
              removedAliasPaths.add(aliasFile.path);
              reconciledAliasArchived++;
              reconciledAliasBackups.push({ path: aliasFile.path, backupPath, reason: "other_alias_divergent" });
            }
          } else if (!existingCanon) {
            await ensureReconcileFolder(targetPath.split("/").slice(0, -1).join("/"));
            markInternalPath(aliasFile.path);
            markInternalPath(targetPath);
            if (typeof app.fileManager?.renameFile === "function") await app.fileManager.renameFile(aliasFile, targetPath);
            else if (typeof vault.rename === "function") await vault.rename(aliasFile, targetPath);
            else {
              const aliasBytes = await vault.readBinary(aliasFile);
              await vault.createBinary(targetPath, aliasBytes);
              await trashReconcileEntry(aliasFile);
            }
            forget(aliasFile.path);
            removedAliasPaths.add(aliasFile.path);
            diskByFold.set(nfcKey(targetPath), vault.getAbstractFileByPath(targetPath) || aliasFile);
            reconciledAliasMoved++;
          } else {
            // Target path collided with an existing folder: archive alias bytes losslessly and remove alias file.
            const aliasBytes = await vault.readBinary(aliasFile);
            const backupPath = await archiveDivergentAlias(item.rel, aliasBytes);
            await trashReconcileEntry(aliasFile);
            forget(aliasFile.path);
            removedAliasPaths.add(aliasFile.path);
            reconciledAliasArchived++;
            reconciledAliasBackups.push({ path: aliasFile.path, backupPath, reason: "other_alias_divergent" });
          }
        }
        runCancel.throwIfCancelled();
        if (!shouldContinue()) throw syncError("SYNC_CANCELLED");
        // Prune strictly empty secondary alias folders bottom-up (e.g. other/Files -> other/).
        const secFolderPaths = [];
        for (const secRoot of localOtherInfo.secondaryRoots) {
          for (const folderItem of (localOtherInfo.aliasFoldersByRoot.get(secRoot) || [])) {
            secFolderPaths.push(folderItem.path);
          }
        }
        secFolderPaths.sort((a, b) => b.split("/").length - a.split("/").length || b.localeCompare(a));
        for (const folderPath of secFolderPaths) {
          const folderObj = vault.getAbstractFileByPath(folderPath);
          if (!(folderObj instanceof TFolder)) continue;
          const childPrefix = folderPath + "/";
          const hasRemaining = vault.getAllLoadedFiles().some(entry =>
            entry?.path && !removedAliasPaths.has(entry.path) && entry.path.startsWith(childPrefix),
          );
          if (hasRemaining) continue;
          await trashReconcileEntry(folderObj);
          removedAliasPaths.add(folderPath);
        }
      }
    }

    const listing = adaptListing(rawRemoteListing);
    const loaded = vault.getAllLoadedFiles();

    const distinct = new Map();
    for (const file of listing.files.filter(copyable)) {
      const key = JSON.stringify([file.id, file.path]);
      if (!distinct.has(key)) distinct.set(key, file);
    }
    const rawRemoteFiles = [...distinct.values()];
    const rawRemoteFolders = listing.files.filter(f => f && f.kind === "folder" && ID.test(f.id) && !f.blocked && !f.ignored && !f.pathAmbiguous && validPath(nfc(f.path)));
    const existingFilesList = loaded.filter(file => file instanceof TFile);
    const existingPaths = new Set(existingFilesList.filter(file => !isReservedPath(file.path)).map(file => file.path));
    const prefix = importPrefix(loaded, rawRemoteFiles, existingPaths);
    const remoteFiles = rawRemoteFiles.filter(file => !isLegacyRemoteFlightClubPath(file.path, prefix, rawRemoteFiles));
    const remoteFolders = rawRemoteFolders.filter(folder => !isLegacyRemoteFlightClubPath(folder.path, prefix, rawRemoteFiles));

    const joinPrefix = rel => prefix ? prefix + "/" + rel : rel;
    const stripPrefix = fullPath => {
      const nfcFull = nfc(fullPath);
      if (!prefix) return nfcFull;
      const nfcPrefix = nfc(prefix);
      return nfcFull.startsWith(nfcPrefix + "/") ? nfcFull.slice(nfcPrefix.length + 1) : null;
    };
    const isReservedSystemPath = fullPath => isReservedPath(fullPath, prefix || getLocalRoot());

    const ambiguousFoldersList = Array.isArray(listing.tree?.ambiguousFolders)
      ? listing.tree.ambiguousFolders
      : (Array.isArray(listing.ambiguousFolders) ? listing.ambiguousFolders : []);
    const protectedAmbiguousIds = new Set(
      Array.isArray(listing.tree?.protectedAmbiguousIds)
        ? listing.tree.protectedAmbiguousIds
        : (Array.isArray(listing.protectedAmbiguousIds) ? listing.protectedAmbiguousIds : []),
    );
    const ambiguousFolderPrefixes = ambiguousFoldersList
      .map((af) => foldPath(canonicalizeRelPath(typeof af === "string" ? af : (af?.path || ""))))
      .filter(Boolean);
    const isUnderAmbiguousRemoteFolder = (relPath) => {
      if (!ambiguousFolderPrefixes.length) return false;
      const f = foldPath(canonicalizeRelPath(relPath));
      return ambiguousFolderPrefixes.some((pref) => f === pref || f.startsWith(pref + "/"));
    };

    const counts = {
      saved: 0, downloaded: 0, uploaded: 0, created: 0, movedLocal: 0, movedRemote: 0,
      foldersMovedRemote: 0, foldersCreatedRemote: 0, foldersTrashedRemote: 0,
      prunedEmptyFolders: 0, trashedRemote: 0, archivedConflicts: 0, archivedRemoteDelete: 0, migratedArchive: 0, cleanRemoteDelete: 0,
      reconciledAliasMirrors, reconciledAliasMoved, reconciledAliasArchived,
      duplicateLocalCopies: 0, ignoredLegacyRemote: rawRemoteFiles.length - remoteFiles.length,
      hydratedFromStateStore: 0,
      unchanged: 0, fastSkipped: 0, dirty: 0, deferred: 0, conflicts: 0, skipped: 0,
      available: remoteFiles.length, partial: Boolean(listing.partial),
      canEdit: Boolean(listing.canEdit), volunteerScoped: Boolean(listing.volunteerScoped), bindingRevision: listing.bindingRevision,
      rootId: typeof listing.rootId === "string" && ID.test(listing.rootId) ? listing.rootId : null,
      source: driveSource(listing, prefix),
      prefix, backups: [...reconciledAliasBackups], duplicateCopies: [], warnings: [],
      ambiguousFolders: ambiguousFoldersList,
      protectedAmbiguousIds: [...protectedAmbiguousIds],
      manifestFiles: remoteFiles.map(f => ({ id: f.id, path: f.path, kind: f.kind })),
      pendingStructure: { folderOps: [], fileMoves: [], total: 0 },
    };
    const emit = (status, file, path, extra = {}) => {
      onEntry({
        channel: "drive", status, fileId: file?.id || null, path,
        sourcePath: file?.path || stripPrefix(path) || path,
        kind: file?.kind || null, bindingRevision: listing.bindingRevision,
        editorName: file?.lastEditor?.name || file?.lastModifyingUser?.displayName || null,
        editorUserId: file?.lastEditor?.userId || null,
        editedAt: file?.lastEditor?.at || file?.revision?.modifiedTime || null,
        remoteVersion: file?.revision?.version ?? null,
        remoteSize: file?.revision?.size ?? null,
        ...extra,
      });
    };
    for (const aliasBackup of reconciledAliasBackups) {
      emit("archived_alias", null, aliasBackup.path, { backupPath: aliasBackup.backupPath, reason: aliasBackup.reason });
    }

    const paths = new Map(), sourcePaths = new Map();
    const populatedExactAncestors = new Set();
    const remoteAncestorCase = new Map();
    const collidingAncestorKeys = new Set();
    const recordAncestorPath = rawPath => {
      const parts = nfc(rawPath).split("/").slice(0, -1);
      for (let depth = 1; depth <= parts.length; depth++) {
        const anc = parts.slice(0, depth).join("/");
        populatedExactAncestors.add(anc);
        const key = anc.normalize("NFC").toLowerCase();
        const prev = remoteAncestorCase.get(key);
        if (prev && prev !== anc) collidingAncestorKeys.add(key);
        else if (!prev) remoteAncestorCase.set(key, anc);
      }
    };
    for (const file of remoteFiles) {
      recordAncestorPath(file.path);
      sourcePaths.set(file.id, (sourcePaths.get(file.id) || 0) + 1);
      const key = file.path.normalize("NFC").toLowerCase();
      if (!paths.has(key)) paths.set(key, []);
      paths.get(key).push(file);
    }
    const isEmptyStrayCaseDuplicateFolder = folderPath => {
      const parts = nfc(folderPath).split("/");
      for (let depth = 1; depth <= parts.length; depth++) {
        const anc = parts.slice(0, depth).join("/");
        const key = anc.normalize("NFC").toLowerCase();
        const canonical = remoteAncestorCase.get(key);
        if (canonical && canonical !== anc && !populatedExactAncestors.has(anc)) {
          return true;
        }
      }
      return false;
    };
    const remoteFolderById = new Map();
    const remoteFolderByRelKey = new Map();
    for (const folder of remoteFolders) {
      if (!remoteFolderById.has(folder.id)) remoteFolderById.set(folder.id, folder);
      if (isEmptyStrayCaseDuplicateFolder(folder.path)) continue;
      const relKey = folder.path.normalize("NFC").toLowerCase();
      const existing = remoteFolderByRelKey.get(relKey);
      if (!existing || (populatedExactAncestors.has(nfc(folder.path)) && !populatedExactAncestors.has(nfc(existing.path)))) {
        remoteFolderByRelKey.set(relKey, folder);
      }
    }
    const hasCollidingAncestor = filePath => {
      if (!collidingAncestorKeys.size) return false;
      const parts = nfc(filePath).split("/").slice(0, -1);
      for (let depth = 1; depth <= parts.length; depth++) {
        if (collidingAncestorKeys.has(parts.slice(0, depth).join("/").normalize("NFC").toLowerCase())) return true;
      }
      return false;
    };
    const files = [...paths.values()].flatMap(group => {
      if (group.length === 1 && sourcePaths.get(group[0].id) === 1 && !hasCollidingAncestor(group[0].path)) return group;
      for (const file of group) {
        counts.conflicts++;
        emit("conflict", file, joinPrefix(file.path), { reason: "ambiguous_path" });
      }
      return [];
    });
    const remoteById = new Map(files.map(file => [file.id, file]));
    const remoteByLocalKey = new Map(files.map(file => [joinPrefix(file.path).normalize("NFC").toLowerCase(), file]));
    const allSeenRemoteIds = new Set([
      ...listing.files.map(file => file?.id).filter(Boolean),
      ...protectedAmbiguousIds,
    ]);
    // Note: findLocalEntry & lookupNfc are placed below disk/entryByNfcKey inside sync().
    // Keep tracked NFD entries normalized when comparing paths.

    const disk = new Map(loaded.map(file => [file.path.normalize("NFC").toLowerCase(), file.path]));
    // Hydrate entries from VaultStateStore (IndexedDB) when available, with one-time fallback to legacy data.json entries.
    const effectiveEntries = new Map();
    const hydratedIds = new Set();
    if (!bootstrapVault && activeStateStore && typeof activeStateStore.getAllEntries === "function") {
      try {
        const idbMap = await activeStateStore.getAllEntries();
        if (idbMap && typeof idbMap.values === "function") {
          for (const entry of idbMap.values()) {
            if (!entry || typeof entry !== "object" || !entry.fileId) continue;
            const rawLocal = typeof entry.localPath === "string" && entry.localPath ? nfc(entry.localPath) : "";
            const rawRel = typeof entry.relPath === "string" && entry.relPath ? nfc(entry.relPath) : "";
            const keyPath = rawLocal && (!prefix || stripPrefix(rawLocal) !== null)
              ? rawLocal
              : (rawRel ? joinPrefix(rawRel) : rawLocal);
            if (!keyPath) continue;
            effectiveEntries.set(keyPath, {
              ...entry,
              userId: entry.userId || identity.userId,
              sourcePath: entry.sourcePath || rawRel || stripPrefix(keyPath) || keyPath,
              sha256: entry.sha256 || entry.localSha256 || "",
              remoteSha256: entry.remoteSha256 || entry.sha256 || entry.localSha256 || "",
            });
            hydratedIds.add(String(entry.fileId));
          }
        }
      } catch {}
    }
    counts.hydratedFromStateStore = hydratedIds.size;
    for (const [ep, row] of entries) {
      if (!effectiveEntries.has(ep) && (!row?.fileId || !hydratedIds.has(String(row.fileId)) || row.kind === "platform")) {
        effectiveEntries.set(ep, row);
      }
    }
    const entryByNfcKey = new Map();
    for (const [ep, row] of effectiveEntries) {
      const ek = nfcKey(ep);
      if (!entryByNfcKey.has(ek)) entryByNfcKey.set(ek, row);
    }
    const findLocalEntry = p => {
      if (!p) return null;
      const direct = vault.getAbstractFileByPath(p);
      if (direct) return direct;
      const mapped = disk.get(nfcKey(p));
      return mapped ? vault.getAbstractFileByPath(mapped) : null;
    };
    const lookupNfc = p => {
      if (!p) return lookup(p);
      const direct = lookup(p);
      if (direct !== undefined && direct !== null) return direct;
      const mapped = disk.get(nfcKey(p));
      if (mapped) {
        const viaDisk = lookup(mapped);
        if (viaDisk !== undefined && viaDisk !== null) return viaDisk;
      }
      return entryByNfcKey.get(nfcKey(p));
    };
    const dirs = new Map();
    function ensureFolder(folderPath) {
      if (!folderPath) return Promise.resolve();
      const dirKey = folderPath.normalize("NFC").toLowerCase();
      if (!dirs.has(dirKey)) dirs.set(dirKey, (async () => {
        await ensureFolder(folderPath.split("/").slice(0, -1).join("/"));
        const existing = vault.getAbstractFileByPath(folderPath);
        if (existing instanceof TFolder) return;
        const foldedPath = disk.get(dirKey);
        if (foldedPath && foldedPath !== folderPath) {
          const foldedEntry = vault.getAbstractFileByPath(foldedPath);
          if (foldedEntry instanceof TFolder) return;
          throw syncError("REVISION_CONFLICT");
        }
        if (existing) {
          throw syncError("REVISION_CONFLICT");
        }
        sameIdentity(identity);
        markInternalPath(folderPath);
        await vault.createFolder(folderPath);
        markInternalPath(folderPath);
        disk.set(dirKey, folderPath);
      })());
      return dirs.get(dirKey);
    }
    async function renameLocal(fileObj, targetPath) {
      await ensureFolder(targetPath.split("/").slice(0, -1).join("/"));
      const oldPath = fileObj.path;
      markInternalPath(oldPath);
      markInternalPath(targetPath);
      if (typeof app.fileManager?.renameFile === "function") await app.fileManager.renameFile(fileObj, targetPath);
      else await vault.rename(fileObj, targetPath);
      disk.delete(oldPath.normalize("NFC").toLowerCase());
      disk.set(targetPath.normalize("NFC").toLowerCase(), targetPath);
    }
    async function removeLocal(fileObj, reason = "sync_delete", fileId = null) {
      const oldPath = fileObj.path;
      markInternalPath(oldPath);
      await safeIo.safeVaultDelete(fileObj, { reason, fileId });
      disk.delete(oldPath.normalize("NFC").toLowerCase());
    }
    // A TFile is mutable. Guard the original path, the binding and the live
    // editor before archiving and again after the WAL's asynchronous writes.
    const pendingLocalDelete = new Set();
    function canArchiveLocal(file, path, fileId, tracked) {
      sameIdentity(identity);
      const current = lookupNfc(path);
      return !isCancelled() && file.path === path && vault.getAbstractFileByPath(path) === file
        && (!current?.fileId || (tracked && current.fileId === fileId && current.userId === identity.userId))
        && !isEditorDirty(file) && !isActivelyTyping(file) && !isActiveLiveFile(path)
        && !leases.isLiveProtected(path) && !leases.isLiveProtected(fileId);
    }
    async function archiveAndRemove(file, path, fileId, tracked, rel, bytes, hash, category) {
      const originalBindingId = lookup(path)?.fileId;
      const canDelete = () => canArchiveLocal(file, path, fileId, tracked) && lookup(path)?.fileId === originalBindingId;
      const defer = () => {
        pendingLocalDelete.add(file);
        counts.deferred++;
        emit("deferred", null, path, { reason: "open_editor", fileId });
        return null;
      };
      if (!canDelete()) return defer();
      const backup = await writeArchiveBackup(rel, bytes, category);
      if (!canDelete()) return defer();
      const result = await safeIo.safeVaultDelete(file, {
        reason: "sync_delete", fileId, expectedSha256: hash, canDelete, onDeleting: markInternalPath,
      });
      if (!result?.ok || result.skipped) return defer();
      disk.delete(nfcKey(path));
      return backup;
    }
    async function writeArchiveBackup(relPath, bytesBuffer, category = "conflicts") {
      const archiveBase = archiveRootDir();
      const baseFlat = flattenArchiveFileName(relPath || "note.md");
      const dotIdx = baseFlat.lastIndexOf(".");
      const hasExt = dotIdx > 0 && baseFlat.length - dotIdx <= 16;
      const stem = hasExt ? baseFlat.slice(0, dotIdx) : baseFlat;
      const ext = hasExt ? baseFlat.slice(dotIdx) : "";
      let backupPath = "";
      for (let suffix = 1; ; suffix++) {
        const fileName = suffix === 1 ? baseFlat : `${stem} - ${suffix}${ext}`;
        const candidate = `${archiveBase}/${category}/${runStamp}/${fileName}`;
        const key = candidate.normalize("NFC").toLowerCase();
        if (!usedArchiveKeys.has(key) && !disk.has(key) && !vault.getAbstractFileByPath(candidate)) {
          usedArchiveKeys.add(key);
          backupPath = candidate;
          break;
        }
      }
      await ensureFolder(backupPath.split("/").slice(0, -1).join("/"));
      sameIdentity(identity);
      markInternalPath(backupPath);
      await vault.createBinary(backupPath, bytesBuffer);
      disk.set(backupPath.normalize("NFC").toLowerCase(), backupPath);
      return backupPath;
    }
    async function writeLocalBytes(localPath, bytesBuffer, textFile, meta = {}) {
      markInternalPath(localPath);
      const existing = findLocalEntry(localPath);
      if (existing instanceof TFile) {
        const payload = textFile
          ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytesBuffer)
          : bytesBuffer;
        const wr = await safeIo.safeVaultWrite(existing, payload, {
          op: meta.op || "sync_write",
          reason: meta.reason || "writeLocalBytes",
          fileId: meta.fileId || null,
          textFile: Boolean(textFile),
          allowShrink: meta.allowShrink !== undefined ? Boolean(meta.allowShrink) : (extOf(localPath) !== "canvas"),
          onMonotonicityViolation: meta.onMonotonicityViolation || "conflict_copy",
        });
        if (wr?.blocked) {
          const err = syncError("CANVAS_MONOTONICITY_BLOCKED");
          err.conflictPath = wr.conflictPath || null;
          err.monotonicity = wr.monotonicity || null;
          throw err;
        }
        if (textFile && extOf(localPath) === "canvas") {
          notifyCanvasDiskUpdated(localPath, payload, { fileId: meta.fileId || null, version: meta.version || null, prevDiskSha: meta.prevDiskSha || null });
        }
        return findLocalEntry(localPath) || existing;
      }
      await ensureFolder(localPath.split("/").slice(0, -1).join("/"));
      const created = await vault.createBinary(localPath, bytesBuffer);
      disk.set(localPath.normalize("NFC").toLowerCase(), localPath);
      if (textFile && extOf(localPath) === "canvas") {
        notifyCanvasDiskUpdated(localPath, bytesBuffer, { fileId: meta.fileId || null, version: meta.version || null });
      }
      return created;
    }
    async function downloadRemoteBytes(file) {
      const remote = await syncCall(identity, { file: file.id, revision: listing.bindingRevision });
      if (remote.file?.id !== file.id || remote.file?.path !== (file[wirePath] || file.path) || !VERSION.test(remote.revision?.version) ||
        !SHA.test(remote.sha256) || typeof remote.base64 !== "string" || remote.base64.length > 11_400_000) {
        throw syncError("SYNC_UNAVAILABLE");
      }
      const data = fromBase64(remote.base64);
      if (await hashBytes(data) !== remote.sha256) throw syncError("CONTENT_MISMATCH");
      return { ...remote, data };
    }

    // Track current known baselines for this user across bindingRevision updates.
    // v1.18.0: prune stale pre-prefix / out-of-root / missing-on-disk baselines that caused infinite structure prompts.
    // v1.19.0: in bootstrap modes (FRESH / COPIED_VAULT / IDB_EVICTED), treat base snapshot as empty so copied/fresh vaults NEVER queue mass deletes.
    const trackedById = new Map();
    const staleEntryPaths = [];
    for (const [trackedPath, row] of (bootstrapVault ? [] : effectiveEntries)) {
      if (row?.userId !== identity.userId || row.kind === "platform") continue;
      if (isReservedSystemPath(trackedPath) || stripPrefix(trackedPath) === null || isLegacyFlightClubSubtree(trackedPath, prefix, rawRemoteFiles)) {
        if (prefix && stripPrefix(trackedPath) === null && !isReservedSystemPath(trackedPath)) {
          const existsOnDisk = vault.getAbstractFileByPath(trackedPath) instanceof TFile;
          const expectedInRoot = row?.sourcePath ? joinPrefix(row.sourcePath) : null;
          const canonicalExistsInRoot = Boolean(expectedInRoot && (
            vault.getAbstractFileByPath(expectedInRoot) instanceof TFile ||
            (typeof lookup === "function" && lookup(expectedInRoot)?.fileId === row.fileId)
          ));
          if (!existsOnDisk || canonicalExistsInRoot) staleEntryPaths.push(trackedPath);
        }
        continue;
      }
      const list = trackedById.get(row.fileId) || [];
      list.push([trackedPath, row]);
      trackedById.set(row.fileId, list);
    }
    for (const stalePath of staleEntryPaths) forget(stalePath);

    const folderMap = driveFolders instanceof Map ? driveFolders : new Map(Array.isArray(driveFolders) ? driveFolders : []);
    const pendingFolderList = bootstrapVault ? [] : (Array.isArray(pendingFolderOps) ? [...pendingFolderOps] : []);
    const pendingMoveList = bootstrapVault ? [] : (Array.isArray(pendingMoves) ? [...pendingMoves] : []);
    const consumedFolderOps = new Set();
    const removeFolderOp = (item) => {
      const raw = item?.rawOp || item;
      consumedFolderOps.add(item);
      consumedFolderOps.add(raw);
      consumeFolderOp(raw);
      if (Array.isArray(pendingFolderOps)) {
        const idx = pendingFolderOps.indexOf(raw);
        if (idx !== -1) pendingFolderOps.splice(idx, 1);
      }
    };
    const removeMoveOp = (item) => {
      const raw = item?.rawMove || item;
      consumeMove(raw);
      if (Array.isArray(pendingMoves)) {
        const idx = pendingMoves.indexOf(raw);
        if (idx !== -1) pendingMoves.splice(idx, 1);
      }
    };

    const priorRevs = new Set();
    if (typeof lastSyncedBindingRevision === "string" && UUID.test(lastSyncedBindingRevision)) {
      priorRevs.add(lastSyncedBindingRevision);
    } else if (typeof lastBindingRevision === "string" && UUID.test(lastBindingRevision)) {
      priorRevs.add(lastBindingRevision);
    }
    const rowRevs = new Set();
    for (const [trackedPath, row] of effectiveEntries) {
      if (row?.userId !== identity.userId || row.kind === "platform") continue;
      if (isReservedSystemPath(trackedPath) || stripPrefix(trackedPath) === null || isLegacyFlightClubSubtree(trackedPath, prefix, rawRemoteFiles)) continue;
      if (typeof row?.bindingRevision === "string" && UUID.test(row.bindingRevision)) {
        rowRevs.add(row.bindingRevision);
        priorRevs.add(row.bindingRevision);
      }
    }
    const rootSwitched = Boolean(
      typeof lastSyncedRootId === "string" && ID.test(lastSyncedRootId) &&
      typeof listing.rootId === "string" && ID.test(listing.rootId) &&
      lastSyncedRootId !== listing.rootId,
    );
    const syncedRevSwitched = Boolean(
      typeof lastSyncedBindingRevision === "string" && UUID.test(lastSyncedBindingRevision) &&
      typeof listing.bindingRevision === "string" && UUID.test(listing.bindingRevision) &&
      lastSyncedBindingRevision !== listing.bindingRevision,
    );
    const allTrackedRowsDifferentRev = Boolean(
      rowRevs.size > 0 &&
      typeof listing.bindingRevision === "string" && UUID.test(listing.bindingRevision) &&
      !rowRevs.has(listing.bindingRevision),
    );
    const bindingTransition = Boolean(
      rootSwitched ||
      syncedRevSwitched ||
      allTrackedRowsDifferentRev ||
      (priorRevs.size > 0 && typeof listing.bindingRevision === "string" && !priorRevs.has(listing.bindingRevision)),
    );
    if (bindingTransition) {
      counts.bindingTransition = true;
      for (const op of pendingFolderList) removeFolderOp(op);
      for (const m of pendingMoveList) removeMoveOp(m);
      // v1.17.6: pending deletes survive a binding transition (file IDs are stable); they are held this cycle
      // and their files are never downloaded again. Dropping them here resurrected deleted files.
      pendingFolderList.length = 0;
      pendingMoveList.length = 0;
    }

    // Remember remote Drive folders that are not currently pending a local folder rename/delete.
    const pendingOldFolders = new Set();
    for (const op of pendingFolderList) {
      if (op?.oldPath) pendingOldFolders.add(op.oldPath.normalize("NFC").toLowerCase());
      if (op?.path) pendingOldFolders.add(op.path.normalize("NFC").toLowerCase());
    }
    for (const folder of remoteFolders) {
      if (isEmptyStrayCaseDuplicateFolder(folder.path)) continue;
      const localFolderPath = joinPrefix(folder.path);
      if (!pendingOldFolders.has(localFolderPath.normalize("NFC").toLowerCase())) {
        const meta = {
          userId: identity.userId,
          folderId: folder.id,
          sourcePath: folder.path,
          bindingRevision: listing.bindingRevision,
          version: String(folder.revision?.version || "1"),
        };
        folderMap.set(localFolderPath, meta);
        rememberFolder(localFolderPath, meta);
      }
    }

    // 0) Detect ALL local structural changes (folder ops + locally moved/renamed files where Drive path hasn't changed).
    const handledMoveIds = new Set();
    const deferredStructureIds = new Set();
    const deferredStructureLocalPaths = new Set();
    const pendingDeleteIds = (bindingTransition || bootstrapVault)
      ? new Set()
      : new Set((Array.isArray(pendingDeletes) ? pendingDeletes : []).map(d => d?.fileId).filter(Boolean));

    const resolveEmbeddedDriveId = async localFile => {
      if (!(localFile instanceof TFile) || !isMdPath(localFile.path)) return null;
      const fm = app.metadataCache?.getFileCache?.(localFile)?.frontmatter;
      if (fm && typeof fm === "object") {
        const cachedId = extractDriveIdFromMeta(fm);
        if (cachedId && ID.test(cachedId)) return cachedId;
      }
      if (Number.isFinite(localFile.stat?.size) && localFile.stat.size > 1_048_576) return null;
      try {
        const bytes = await vault.readBinary(localFile);
        if (bytes.byteLength > 1_048_576) return null;
        const headText = new TextDecoder("utf-8", { fatal: false }).decode(
          bytes.byteLength > 16_384 ? new Uint8Array(bytes, 0, 16_384) : bytes,
        );
        return extractEmbeddedDriveIdFromText(headText);
      } catch {
        return null;
      }
    };

    // Synthesize file move candidates from explicit pendingMoves, baseline path divergence, AND embedded Drive ID / MD5 identity.
    const effectiveMoveById = new Map();
    for (const move of pendingMoveList) {
      if (!move?.fileId || !move?.newPath) continue;
      const remote = remoteById.get(move.fileId);
      const relTarget = stripPrefix(move.newPath);
      const targetFile = findLocalEntry(move.newPath);
      if (!remote) {
        // Keep queued move when listing is partial so a truncated scan never drops user renames.
        if (!listing.partial) removeMoveOp(move);
        continue;
      }
      if (!relTarget || !validPath(nfc(relTarget)) || !(targetFile instanceof TFile) || isReservedSystemPath(move.newPath) || isLegacyFlightClubSubtree(move.newPath, prefix, rawRemoteFiles)) {
        removeMoveOp(move);
        continue;
      }
      const desiredOldPath = joinPrefix(remote.path);
      if (nfcKey(desiredOldPath) === nfcKey(move.newPath) && desiredOldPath === move.newPath) {
        removeMoveOp(move);
        continue;
      }
      effectiveMoveById.set(remote.id, {
        fileId: remote.id,
        oldPath: desiredOldPath,
        newPath: targetFile.path || move.newPath,
        relTarget: nfc(relTarget),
        rawMove: move,
      });
    }
    if (!bindingTransition) {
      for (const file of files) {
        if (effectiveMoveById.has(file.id)) continue;
        const desiredPath = joinPrefix(file.path);
        // If a canonical file already exists at desiredPath on disk, do NOT synthesize a conflicting move from a stale tracker.
        if (findLocalEntry(desiredPath) instanceof TFile) continue;
        const trackedList = (trackedById.get(file.id) || []).filter(([p]) => findLocalEntry(p) instanceof TFile);
        if (trackedList.length !== 1) continue;
        const [localCurrentPath, localBase] = trackedList[0];
        if (!localCurrentPath || nfcKey(localCurrentPath) === nfcKey(desiredPath)) continue;
        // If localBase.sourcePath === file.path (or no sourcePath), Drive did NOT move the file — the user moved it locally!
        const driveDidNotMove = !localBase?.sourcePath || nfc(localBase.sourcePath) === nfc(file.path);
        if (!driveDidNotMove) continue;
        const relTarget = stripPrefix(localCurrentPath);
        if (!relTarget || !validPath(nfc(relTarget)) || isReservedSystemPath(localCurrentPath) || isLegacyFlightClubSubtree(localCurrentPath, prefix, rawRemoteFiles)) continue;
        effectiveMoveById.set(file.id, {
          fileId: file.id,
          oldPath: desiredPath,
          newPath: localCurrentPath,
          relTarget: nfc(relTarget),
          rawMove: null,
        });
      }
    }

    // Protect files belonging to locally deleted or moved-out folders so identity matching never treats them as moves
    // and Step 3/3B never re-downloads them before confirmed folder trash completes.
    const pendingDeleteFolderRelPrefixes = [];
    for (const op of pendingFolderList) {
      if (!op || typeof op !== "object") continue;
      const isDel = op.kind === "delete_folder" || op.op === "trash_folder";
      const isMoveOut = (op.kind === "rename_folder" || op.op === "move_folder") && op.oldPath && op.newPath && stripPrefix(op.oldPath) && !stripPrefix(op.newPath);
      const rawLocal = isDel ? op.path : (isMoveOut ? op.oldPath : null);
      const rel = rawLocal ? stripPrefix(rawLocal) : null;
      if (rel) pendingDeleteFolderRelPrefixes.push(nfc(rel).normalize("NFC").toLowerCase());
    }
    const matchesPendingDeleteFolder = relFilePath => {
      if (!pendingDeleteFolderRelPrefixes.length || !relFilePath) return false;
      const key = nfc(relFilePath).normalize("NFC").toLowerCase();
      return pendingDeleteFolderRelPrefixes.some(p => key === p || key.startsWith(p + "/"));
    };

    // Identity-based local move discovery: catches files/folders moved outside Obsidian, via Explorer/Relay,
    // after baseline loss, or during folder drags — preventing Drive from re-downloading duplicates to old paths!
    const missingRemoteFiles = files.filter(file => {
      if (effectiveMoveById.has(file.id) || pendingDeleteIds.has(file.id)) return false;
      if (matchesPendingDeleteFolder(file.path)) return false;
      const desiredPath = joinPrefix(file.path);
      return !(findLocalEntry(desiredPath) instanceof TFile);
    });
    if (!bootstrapVault && missingRemoteFiles.length > 0) {
      const missingById = new Map(missingRemoteFiles.map(f => [f.id, f]));
      const missingByMd5 = new Map();
      const missingSizes = new Set();
      let hasUnsizedMissing = false;
      for (const f of missingRemoteFiles) {
        const md5 = typeof f.revision?.md5Checksum === "string" ? f.revision.md5Checksum.toLowerCase() : null;
        if (!md5) continue;
        const list = missingByMd5.get(md5) || [];
        list.push(f);
        missingByMd5.set(md5, list);
        const parsedSize = f.revision?.size != null && /^\d+$/.test(String(f.revision.size)) ? Number(f.revision.size) : NaN;
        if (Number.isFinite(parsedSize)) missingSizes.add(parsedSize);
        else hasUnsizedMissing = true;
      }
      const claimedMoveTargetKeys = new Set(
        [...effectiveMoveById.values()].map(m => m.newPath.normalize("NFC").toLowerCase()),
      );
      const embeddedHitsById = new Map();
      const md5HitsById = new Map();
      let scannedCandidates = 0;
      for (const localFile of existingFilesList) {
        if (isCancelled()) break;
        if (isReservedSystemPath(localFile.path) || IGNORED_LOCAL_FILE.test(localFile.path)) continue;
        if (isLegacyFlightClubSubtree(localFile.path, prefix, rawRemoteFiles)) continue;
        const rel = stripPrefix(localFile.path);
        if (!rel || !validPath(rel)) continue;
        const normLocal = localFile.path.normalize("NFC").toLowerCase();
        if (remoteByLocalKey.has(normLocal) || claimedMoveTargetKeys.has(normLocal)) continue;
        // Yield periodically to keep Obsidian's editor and file-open UI responsive during large scans.
        if (++scannedCandidates % 12 === 0) await new Promise(resolve => setTimeout(resolve, 0));
        let matchedByEmbedded = false;
        if (isMdPath(localFile.path)) {
          const embeddedId = await resolveEmbeddedDriveId(localFile);
          if (embeddedId && missingById.has(embeddedId)) {
            const list = embeddedHitsById.get(embeddedId) || [];
            list.push(localFile.path);
            embeddedHitsById.set(embeddedId, list);
            matchedByEmbedded = true;
          }
        }
        if (!matchedByEmbedded && missingByMd5.size > 0) {
          try {
            const localSize = localFile.stat?.size;
            const sizeCouldMatch = hasUnsizedMissing || !Number.isFinite(localSize) || missingSizes.has(localSize);
            if (sizeCouldMatch && (!Number.isFinite(localSize) || localSize <= 8_388_608)) {
              const localBytes = await vault.readBinary(localFile);
              if (localBytes.byteLength <= 8_388_608 && (hasUnsizedMissing || missingSizes.has(localBytes.byteLength))) {
                const localMd5 = md5Hex(localBytes);
                const md5Matches = missingByMd5.get(localMd5);
                if (md5Matches && md5Matches.length === 1) {
                  const targetRemote = md5Matches[0];
                  const list = md5HitsById.get(targetRemote.id) || [];
                  list.push(localFile.path);
                  md5HitsById.set(targetRemote.id, list);
                }
              }
            }
          } catch { /* ignore unreadable candidate */ }
        }
      }
      for (const file of missingRemoteFiles) {
        const candidates = embeddedHitsById.get(file.id) || md5HitsById.get(file.id);
        if (!candidates || candidates.length !== 1) continue;
        const movedLocalPath = candidates[0];
        const relTarget = stripPrefix(movedLocalPath);
        if (!relTarget || !validPath(relTarget)) continue;
        const desiredPath = joinPrefix(file.path);
        if (movedLocalPath === desiredPath) continue;
        effectiveMoveById.set(file.id, {
          fileId: file.id,
          oldPath: desiredPath,
          newPath: movedLocalPath,
          relTarget,
          rawMove: null,
          discoveredByIdentity: true,
        });
      }
    }

    // Preserve detected move locations so structureMode === "revert" MOVES files back instead of re-downloading duplicates!
    const revertCandidatesById = new Map(effectiveMoveById);
    const revertedFromDirs = [];

    const findFolderMeta = targetPath => {
      if (!targetPath) return null;
      const direct = folderMap.get(targetPath);
      if (direct) return direct;
      const wantKey = String(targetPath).normalize("NFC").toLowerCase();
      for (const [k, v] of folderMap.entries()) {
        if (String(k).normalize("NFC").toLowerCase() === wantKey) return v;
      }
      return null;
    };

    // Validate pendingFolderOps against current local & Drive state.
    const validFolderOps = [];
    for (const op of pendingFolderList) {
      if (!op || typeof op !== "object") continue;
      const opKind = op.kind === "rename_folder" || op.op === "move_folder"
        ? "rename_folder"
        : op.kind === "create_folder" || op.op === "create_folder"
          ? "create_folder"
          : op.kind === "delete_folder" || op.op === "trash_folder"
            ? "delete_folder"
            : op.kind;
      if (opKind === "rename_folder" && op.oldPath && op.newPath) {
        const relOld = stripPrefix(op.oldPath);
        const relNew = stripPrefix(op.newPath);
        const targetFolder = findLocalEntry(op.newPath);
        if (relOld && !relNew && targetFolder instanceof TFolder && !isReservedSystemPath(op.newPath)) {
          // Folder moved OUT of localVaultRoot: keep local destination outside root and treat Drive source as a
          // confirmed folder delete so Step 3 never re-downloads duplicates back into Drive root!
          const remoteFolder = (op.folderId && remoteFolderById.get(op.folderId))
            || remoteFolderByRelKey.get(relOld.normalize("NFC").toLowerCase())
            || (findFolderMeta(op.oldPath)?.folderId && remoteFolderById.get(findFolderMeta(op.oldPath).folderId));
          if (remoteFolder) {
            validFolderOps.push({
              ...op,
              rawOp: op,
              kind: "delete_folder",
              path: op.oldPath,
              movedOutTo: op.newPath,
              relOld: nfc(relOld),
              folderId: remoteFolder.id,
              remoteFolder,
              onlyIfEmpty: false,
            });
          } else if (!listing.partial) {
            removeFolderOp(op);
          }
          continue;
        }
        if (!relOld && relNew && targetFolder instanceof TFolder && !isReservedSystemPath(op.newPath)) {
          const FORBIDDEN_INTO_RE = /^(?:(?:(?:інше|інша|other)\/)?(?:00\s+)?(?:FlightClub Platform|FlightClub Shared|FlightClub Sync Archive)|Майно|Люди|Події|Приховані)(?:\/|$)/iu;
          if (!validPath(nfc(relNew)) || FORBIDDEN_INTO_RE.test(relNew) || isLegacyFlightClubSubtree(op.newPath, prefix, rawRemoteFiles) || remoteFolderByRelKey.has(relNew.normalize("NFC").toLowerCase())) {
            removeFolderOp(op);
            continue;
          }
          validFolderOps.push({ ...op, rawOp: op, kind: "create_folder", path: op.newPath, relNew: nfc(relNew) });
          continue;
        }
        if (!relOld || !relNew || !validPath(nfc(relNew)) || !(targetFolder instanceof TFolder) || isReservedSystemPath(op.newPath) || isLegacyFlightClubSubtree(op.newPath, prefix, rawRemoteFiles) || relOld === relNew) {
          removeFolderOp(op);
          continue;
        }
        const remoteFolder = (op.folderId && remoteFolderById.get(op.folderId))
          || (relOld && remoteFolderByRelKey.get(relOld.normalize("NFC").toLowerCase()))
          || (findFolderMeta(op.oldPath)?.folderId && remoteFolderById.get(findFolderMeta(op.oldPath).folderId))
          || (findFolderMeta(op.newPath)?.folderId && remoteFolderById.get(findFolderMeta(op.newPath).folderId));
        validFolderOps.push({ ...op, rawOp: op, kind: "rename_folder", relOld: nfc(relOld), relNew: nfc(relNew), folderId: remoteFolder?.id || op.folderId || null, remoteFolder });
      } else if (opKind === "create_folder" && op.path) {
        const relNew = stripPrefix(op.path);
        const targetFolder = findLocalEntry(op.path);
        const FORBIDDEN_FOLDER_RE = /^(?:(?:(?:інше|інша|other)\/)?(?:00\s+)?(?:FlightClub Platform|FlightClub Shared|FlightClub Sync Archive)|Майно|Люди|Події|Приховані)(?:\/|$)/iu;
        if (!relNew || !validPath(nfc(relNew)) || !(targetFolder instanceof TFolder) || isReservedSystemPath(op.path) || FORBIDDEN_FOLDER_RE.test(relNew) || isLegacyFlightClubSubtree(op.path, prefix, rawRemoteFiles)) {
          removeFolderOp(op);
          continue;
        }
        if (remoteFolderByRelKey.has(relNew.normalize("NFC").toLowerCase())) {
          removeFolderOp(op);
          continue;
        }
        validFolderOps.push({ ...op, rawOp: op, kind: "create_folder", relNew: nfc(relNew) });
      } else if (opKind === "delete_folder" && op.path) {
        const relOld = stripPrefix(op.path);
        const stillExists = findLocalEntry(op.path) instanceof TFolder;
        if (stillExists || !relOld) {
          removeFolderOp(op);
          continue;
        }
        const remoteFolder = (op.folderId && remoteFolderById.get(op.folderId))
          || remoteFolderByRelKey.get(relOld.normalize("NFC").toLowerCase())
          || (findFolderMeta(op.path)?.folderId && remoteFolderById.get(findFolderMeta(op.path).folderId));
        if (!remoteFolder) {
          if (!listing.partial) removeFolderOp(op);
          continue;
        }
        validFolderOps.push({
          ...op,
          rawOp: op,
          kind: "delete_folder",
          relOld: nfc(relOld),
          folderId: remoteFolder.id,
          remoteFolder,
          onlyIfEmpty: op.onlyIfEmpty !== false,
        });
      } else {
        removeFolderOp(op);
      }
    }

    const activeDeleteFolderPrefixes = [];
    if (structureMode !== "revert") {
      for (const op of validFolderOps) {
        if (op.kind === "delete_folder" && op.relOld) {
          activeDeleteFolderPrefixes.push(op.relOld.normalize("NFC").toLowerCase());
        }
      }
    }
    const isUnderActiveDeleteFolder = relFilePath => {
      if (!activeDeleteFolderPrefixes.length || !relFilePath) return false;
      const key = nfc(relFilePath).normalize("NFC").toLowerCase();
      return activeDeleteFolderPrefixes.some(p => key === p || key.startsWith(p + "/"));
    };

    // Shared bounded Drive probe used by Preflight Safety Gate, Step 4 (tracked files), and Step 5 (embedded Drive IDs).
    // Batched `checkIds` distinguishes policy_excluded vs confirmed trashed in 1 call per 50 IDs and caches results for Step 4.
    const GONE_CODES = new Set(["TRASHED", "NOT_FOUND", "FILE_NOT_FOUND", "OUTSIDE_VAULT"]);
    let probeBudget = 120;
    const probeGoneCache = new Map();
    const probeGonePending = new Map();
    const remoteStatusById = new Map();
    let batchCheckSupported = true;
    const probeBatchGoneOnDrive = async (ids) => {
      if (!batchCheckSupported || bindingTransition) return;
      const uniqueIds = [...new Set(ids.filter(id => ID.test(String(id || "")) && !probeGoneCache.has(String(id))))];
      for (let off = 0; off < uniqueIds.length && !isCancelled(); off += 50) {
        const chunk = uniqueIds.slice(off, off + 50);
        try {
          const res = await syncCall(identity, { checkIds: chunk.join(","), revision: listing.bindingRevision });
          if (res?.bindingRevision && res.bindingRevision !== listing.bindingRevision) throw syncError("ROOT_BINDING_CHANGED");
          if (res && res.results && typeof res.results === "object") {
            for (const idStr of chunk) {
              const st = res.results[idStr];
              if (st) remoteStatusById.set(idStr, st);
              if (st === "trashed" || st === "not_found") probeGoneCache.set(idStr, true);
              else if (st === "present" || st === "policy_excluded") probeGoneCache.set(idStr, false);
            }
          } else {
            batchCheckSupported = false;
            return;
          }
        } catch (err) {
          if (err?.code === "AUTH_REQUIRED" || err?.code === "ROOT_BINDING_CHANGED" || err?.code === "SYNC_CANCELLED") throw err;
          batchCheckSupported = false;
          return;
        }
      }
    };
    const confirmGoneOnDrive = async (fileId, rowBindingRev = null) => {
      const idStr = String(fileId || "");
      if (!ID.test(idStr)) return false;
      if (bindingTransition && (rootSwitched || !rowBindingRev || rowBindingRev !== listing.bindingRevision)) return true;
      if (probeGoneCache.has(idStr)) return probeGoneCache.get(idStr);
      if (probeGonePending.has(idStr)) return probeGonePending.get(idStr);
      if (probeBudget <= 0) return false;
      probeBudget--;
      const job = (async () => {
        try {
          await syncCall(identity, { file: idStr, revision: listing.bindingRevision });
          probeGoneCache.set(idStr, false);
          remoteStatusById.set(idStr, "present");
          return false;
        } catch (err) {
          if (err?.code === "AUTH_REQUIRED" || err?.code === "ROOT_BINDING_CHANGED" || err?.code === "SYNC_CANCELLED") throw err;
          const gone = GONE_CODES.has(err?.code);
          probeGoneCache.set(idStr, gone);
          if (gone) remoteStatusById.set(idStr, err?.code === "TRASHED" ? "trashed" : "not_found");
          return gone;
        } finally {
          probeGonePending.delete(idStr);
        }
      })();
      probeGonePending.set(idStr, job);
      return job;
    };

    // Preflight planDriveSync() + FULL evaluateSafetyGate() BEFORE Step 1A/1B/1C/2/3/4/5 execute ANY mutation!
    const preflightHeldDeleteIds = new Set();
    if (bindingTransition) {
      for (const d of (Array.isArray(pendingDeletes) ? pendingDeletes : [])) {
        if (d?.fileId && remoteById.has(d.fileId)) preflightHeldDeleteIds.add(d.fileId);
      }
    }
    for (const seenId of allSeenRemoteIds) {
      if (!remoteById.has(seenId) && !remoteStatusById.has(seenId)) {
        remoteStatusById.set(seenId, "present");
      }
    }
    // P0-3: On a Drive checkpoint switch (bindingTransition), evaluate planDriveSync/SafetyGate in adopt mode
    // (empty base, FRESH vaultState) so live-open Obsidian clients never false-block on MASS_LOCAL_DELETE!
    const planVaultState = (bindingTransition && vaultState === "NORMAL") ? "FRESH" : vaultState;
    const planBaseEntries = [];
    const missingBaseCandidateIds = [];
    if (!bindingTransition) {
      for (const list of trackedById.values()) {
        for (const [trackedPath, row] of list) {
          if (preflightHeldDeleteIds.has(row.fileId)) continue;
          const rel = stripPrefix(trackedPath);
          if (!rel) continue;
          planBaseEntries.push({
            fileId: row.fileId,
            relPath: rel,
            localPath: trackedPath,
            version: String(row.version || ""),
            sha256: row.sha256 || "",
            localSha256: row.sha256 || "",
            localMtime: row.localMtime,
            localSize: row.localSize,
          });
          if (!remoteById.has(row.fileId) && !allSeenRemoteIds.has(row.fileId) && findLocalEntry(trackedPath) instanceof TFile) {
            missingBaseCandidateIds.push(row.fileId);
          }
        }
      }
    }
    const localDeleteFloor = Number.isFinite(safetyGatePolicy?.maxLocalDeleteFloor) ? safetyGatePolicy.maxLocalDeleteFloor : 10;
    if (!listing.partial && !bootstrapVault && !bindingTransition && missingBaseCandidateIds.length > localDeleteFloor) {
      await probeBatchGoneOnDrive(missingBaseCandidateIds);
    }
    const planLocalFiles = [];
    for (const f of existingFilesList) {
      if (isReservedSystemPath(f.path) || IGNORED_LOCAL_FILE.test(f.path)) continue;
      if (isLegacyFlightClubSubtree(f.path, prefix, rawRemoteFiles)) continue;
      const rel = stripPrefix(f.path);
      if (!rel || !validPath(nfc(rel))) continue;
      planLocalFiles.push({
        path: nfc(rel),
        mtime: f.stat?.mtime,
        size: f.stat?.size,
      });
    }
    // Map from remoteFiles (excluding only multi-parent same-ID rows) so planDriveSync/safetyGate still sees remote case collisions!
    const planRemoteFiles = remoteFiles
      .filter(f => sourcePaths.get(f.id) === 1)
      .map(f => ({
        id: f.id,
        path: f.path,
        version: String(f.revision?.version || ""),
        md5: f.revision?.md5Checksum || null,
      }));
    const destructivePushMode = pushLocal && listing.canEdit && structureMode === "push" && !bindingTransition && !bootstrapVault;
    const planPendingDeletes = destructivePushMode
      ? (Array.isArray(pendingDeletes) ? pendingDeletes.filter(d => d?.fileId && remoteById.has(d.fileId)) : [])
      : [];
    const planPendingMoves = (bootstrapVault || bindingTransition || structureMode === "revert")
      ? []
      : [...effectiveMoveById.values()].map(m => ({
        fileId: m.fileId,
        oldPath: stripPrefix(m.oldPath) || m.oldPath,
        newPath: m.relTarget,
      }));
    const planPendingFolderOps = destructivePushMode
      ? validFolderOps.map(op => ({
        ...op,
        path: op.relOld || op.relNew || stripPrefix(op.path || "") || op.path || "",
      }))
      : [];
    const syncPlan = activePlanDriveSync({
      baseEntries: planBaseEntries,
      localFiles: planLocalFiles,
      remoteFiles: planRemoteFiles,
      remoteFolders,
      pendingDeletes: planPendingDeletes,
      pendingMoves: planPendingMoves,
      pendingFolderOps: planPendingFolderOps,
      vaultState: planVaultState,
      policy: {
        ...(safetyGatePolicy || {}),
        canEdit: Boolean(listing.canEdit),
        pushLocal: Boolean(destructivePushMode),
        partialRemote: Boolean(listing.partial),
        localRoot: prefix,
        remoteStatusById,
        allowBulkTrash,
        allowSafetyOverride,
      },
    });
    const planSafetyGate = syncPlanner.evaluateSafetyGate(syncPlan, {
      baseCount: syncPlan?.stats?.baseCount ?? planBaseEntries.length,
      localCount: syncPlan?.stats?.localCount ?? planLocalFiles.length,
      remoteCount: syncPlan?.stats?.remoteCount ?? files.length,
      vaultState: planVaultState,
      policy: { ...(safetyGatePolicy || {}), allowBulkTrash, allowSafetyOverride },
    });
    counts.warnings = Array.isArray(syncPlan?.warnings) ? syncPlan.warnings : [];
    counts.plan = {
      stats: syncPlan?.stats || null,
      remoteDeletes: syncPlan?.remoteDeletes?.length || 0,
      localDeletes: syncPlan?.localDeletes?.length || 0,
      unconfirmedFolderDeletes: syncPlan?.unconfirmedFolderDeletes?.length || 0,
      uncapturedMissing: syncPlan?.uncapturedMissing?.length || 0,
      homoglyphWarnings: counts.warnings.filter(w => w?.code === "DIRECTION_HOMOGLYPH").length,
      caseCollisions: Array.isArray(syncPlan?.caseCollisions) ? syncPlan.caseCollisions.length : 0,
    };
    if (planSafetyGate.blocked) {
      if (typeof onSafetyGate === "function") {
        try { onSafetyGate(planSafetyGate); } catch {}
      }
      counts.manifestSignature = await computeManifestSignature(listing);
      return {
        ...counts,
        cancelled: false,
        safetyGateBlocked: true,
        safetyGate: planSafetyGate,
        quarantined: activeTransport.getQuarantined(),
      };
    }

    if (structureMode === "revert") {
      for (const op of pendingFolderList) removeFolderOp(op);
      for (const m of pendingMoveList) removeMoveOp(m);
      effectiveMoveById.clear();
      validFolderOps.length = 0;
      activeDeleteFolderPrefixes.length = 0;
    } else if (structureMode === "prompt" && (validFolderOps.length > 0 || effectiveMoveById.size > 0)) {
      // Freeze locally restructured AND deleted folders/files: DO NOT push automatically, DO NOT roll back, DO NOT re-download!
      const mappedFolderOps = validFolderOps.map(op => ({
        kind: op.kind,
        oldPath: op.oldPath || null,
        newPath: op.newPath || op.path || null,
        relOld: op.relOld || null,
        relNew: op.relNew || null,
        folderId: op.folderId || null,
        ...(op.movedOutTo ? { movedOutTo: op.movedOutTo } : {}),
      }));
      counts.pendingStructure = {
        hasChanges: true,
        folderOps: mappedFolderOps,
        folderMoves: mappedFolderOps.filter(op => op.kind === "rename_folder"),
        folderCreates: mappedFolderOps.filter(op => op.kind === "create_folder"),
        folderDeletes: mappedFolderOps.filter(op => op.kind === "delete_folder"),
        fileMoves: [...effectiveMoveById.values()].map(m => ({
          fileId: m.fileId,
          oldPath: m.oldPath,
          newPath: m.newPath,
          relTarget: m.relTarget,
        })),
        total: validFolderOps.length + effectiveMoveById.size,
      };
      for (const m of effectiveMoveById.values()) {
        handledMoveIds.add(m.fileId);
        deferredStructureIds.add(m.fileId);
        deferredStructureLocalPaths.add(m.newPath);
      }
      for (const op of validFolderOps) {
        if (op.kind === "rename_folder" && op.relOld && op.newPath) {
          for (const file of files) {
            if (file.path === op.relOld || file.path.startsWith(op.relOld + "/")) {
              handledMoveIds.add(file.id);
              deferredStructureIds.add(file.id);
              const movedLocalPath = op.newPath + file.path.slice(op.relOld.length);
              deferredStructureLocalPaths.add(movedLocalPath);
            }
          }
        } else if (op.kind === "delete_folder" && op.relOld) {
          const delPref = op.relOld.normalize("NFC").toLowerCase();
          for (const file of files) {
            const fKey = nfc(file.path).normalize("NFC").toLowerCase();
            if (fKey === delPref || fKey.startsWith(delPref + "/")) {
              handledMoveIds.add(file.id);
              deferredStructureIds.add(file.id);
              deferredStructureLocalPaths.add(joinPrefix(file.path));
            }
          }
        }
      }
    } else if (pushLocal && listing.canEdit && structureMode === "push" && !bindingTransition) {
      const synthesizeFolderChildMoves = op => {
        if (!op?.relOld || !op?.relNew || !op?.newPath) return 0;
        const oldPrefixRel = op.relOld + "/";
        const newPrefixRel = op.relNew + "/";
        let added = 0;
        for (const file of files) {
          if (!file.path.startsWith(oldPrefixRel)) continue;
          const nextRel = newPrefixRel + file.path.slice(oldPrefixRel.length);
          const nextLocal = joinPrefix(nextRel);
          if (!(vault.getAbstractFileByPath(nextLocal) instanceof TFile)) continue;
          if (!effectiveMoveById.has(file.id)) {
            effectiveMoveById.set(file.id, {
              fileId: file.id,
              oldPath: joinPrefix(file.path),
              newPath: nextLocal,
              relTarget: nextRel,
              rawMove: null,
              discoveredByIdentity: true,
            });
            added++;
          }
        }
        return added;
      };
      const extraEmptyFolderDeletes = [];
      // 1A) Push newly created folders FIRST (top-down) so move destinations (e.g. 01_00 archive) exist on Drive before moving folders/files into them!
      const createFolderOps = validFolderOps
        .filter(op => op.kind === "create_folder")
        .sort((a, b) => (a.relNew || "").split("/").length - (b.relNew || "").split("/").length);
      for (const op of createFolderOps) {
        if (isCancelled()) break;
        if (remoteFolderByRelKey.has(op.relNew.normalize("NFC").toLowerCase())) {
          removeFolderOp(op);
          continue;
        }
        try {
          const createdFolderRes = await syncCall(identity, {}, {
            action: "create_folder",
            path: op.relNew,
            bindingRevision: listing.bindingRevision,
            requestId: safeRandomUuid(),
          });
          const fid = createdFolderRes.fileId || createdFolderRes.file?.id;
          if (fid) {
            remoteFolderByRelKey.set(op.relNew.normalize("NFC").toLowerCase(), { id: fid, path: op.relNew, kind: "folder" });
            rememberFolder(op.path, {
              userId: identity.userId,
              folderId: fid,
              sourcePath: op.relNew,
              bindingRevision: listing.bindingRevision,
              version: String(createdFolderRes.revision?.version || "1"),
            });
            counts.foldersCreatedRemote++;
            emit("created_folder_remote", { id: fid, path: op.relNew, kind: "folder" }, op.path, { sourcePath: op.relNew });
          }
          removeFolderOp(op);
        } catch {
          // Keep queued for retry on transient failure.
        }
      }

      // 1B) Push folder renames/moves atomically on Google Drive (preserves Drive folder IDs & ACLs!).
      const renameFolderOps = validFolderOps
        .filter(op => op.kind === "rename_folder")
        .sort((a, b) => (a.relOld || "").split("/").length - (b.relOld || "").split("/").length);
      for (const op of renameFolderOps) {
        if (isCancelled()) break;
        const existingRemoteFolder = remoteFolderByRelKey.get(op.relNew.normalize("NFC").toLowerCase());
        // Case-only folder renames (e.g. "01_03 профілі" -> "01_03 Профілі") match their own ID — never treat self as collision.
        const targetAlreadyOnDrive = Boolean(existingRemoteFolder && existingRemoteFolder.id !== op.folderId);
        if (!op.folderId || targetAlreadyOnDrive) {
          // Folder ID was missing or an empty/existing target folder already exists on Drive:
          // move every child file into the target folder via 1C, then safely trash old folder after Step 1C!
          synthesizeFolderChildMoves(op);
          if (op.folderId && targetAlreadyOnDrive) {
            extraEmptyFolderDeletes.push({
              kind: "delete_folder",
              path: op.oldPath,
              relOld: op.relOld,
              folderId: op.folderId,
              onlyIfEmpty: true,
              rawOp: null,
            });
          }
          removeFolderOp(op);
          continue;
        }
        try {
          const movedFolderRes = await syncCall(identity, {}, {
            action: "move_folder",
            fileId: op.folderId,
            path: op.relNew,
            bindingRevision: listing.bindingRevision,
            requestId: safeRandomUuid(),
          });
          const oldPrefixRel = op.relOld + "/";
          const newPrefixRel = (movedFolderRes.file?.path || op.relNew) + "/";
          remoteFolderByRelKey.delete(op.relOld.normalize("NFC").toLowerCase());
          if (op.remoteFolder) op.remoteFolder.path = movedFolderRes.file?.path || op.relNew;
          remoteFolderByRelKey.set(op.relNew.normalize("NFC").toLowerCase(), op.remoteFolder || { id: op.folderId, path: op.relNew });
          forgetFolder(op.oldPath);
          rememberFolder(op.newPath, {
            userId: identity.userId,
            folderId: op.folderId,
            sourcePath: movedFolderRes.file?.path || op.relNew,
            bindingRevision: listing.bindingRevision,
            version: String(movedFolderRes.revision?.version || "1"),
          });
          // Every child file inside that Drive folder automatically moved with its parent folder on Google Drive!
          for (const file of files) {
            if (file.path.startsWith(oldPrefixRel)) {
              const oldDesiredLocal = joinPrefix(file.path);
              const nextRel = newPrefixRel + file.path.slice(oldPrefixRel.length);
              const nextLocal = joinPrefix(nextRel);
              remoteByLocalKey.delete(oldDesiredLocal.normalize("NFC").toLowerCase());
              file.path = nextRel;
              file[wirePath] = drivePayload(listing, {path:nextRel}).path;
              remoteByLocalKey.set(nextLocal.normalize("NFC").toLowerCase(), file);
              const childMove = effectiveMoveById.get(file.id);
              if (childMove && childMove.newPath === nextLocal) {
                if (childMove.rawMove) removeMoveOp(childMove.rawMove);
                effectiveMoveById.delete(file.id);
              }
              const base = lookup(nextLocal) || lookup(oldDesiredLocal) || (trackedById.get(file.id)?.[0]?.[1]);
              if (base) {
                if (oldDesiredLocal !== nextLocal) forget(oldDesiredLocal);
                remember(nextLocal, {
                  ...base,
                  bindingRevision: listing.bindingRevision,
                  sourcePath: nextRel,
                  canEdit: true,
                });
              }
              handledMoveIds.add(file.id);
            }
          }
          counts.foldersMovedRemote++;
          counts.movedRemote++;
          emit("moved_folder_remote", { id: op.folderId, path: op.relNew, kind: "folder" }, op.newPath, { fromPath: op.oldPath, sourcePath: op.relNew });
          removeFolderOp(op);
        } catch {
          // If folder-level rename/merge fails (e.g., FILE_ALREADY_EXISTS), move child files via 1C, then prune old empty folder!
          synthesizeFolderChildMoves(op);
          if (op.folderId) {
            extraEmptyFolderDeletes.push({
              kind: "delete_folder",
              path: op.oldPath,
              relOld: op.relOld,
              folderId: op.folderId,
              onlyIfEmpty: true,
              rawOp: null,
            });
          }
          removeFolderOp(op);
        }
      }

      // 1C) Push file moves/renames to Google Drive (using fresh remote.revision.version when remote path matches baseline or identity-discovered move).
      for (const move of effectiveMoveById.values()) {
        if (isCancelled()) break;
        if (isLegacyFlightClubSubtree(move.newPath, prefix, rawRemoteFiles)) {
          if (move.rawMove) removeMoveOp(move.rawMove);
          continue;
        }
        const remote = remoteById.get(move.fileId);
        const targetFile = findLocalEntry(move.newPath);
        if (!remote || !(targetFile instanceof TFile)) {
          if (move.rawMove) removeMoveOp(move.rawMove);
          continue;
        }
        const desiredOldPath = joinPrefix(remote.path);
        if (desiredOldPath === move.newPath) {
          if (move.rawMove) removeMoveOp(move.rawMove);
          continue;
        }
        const baseline = lookupNfc(move.newPath) || lookupNfc(move.oldPath) || (trackedById.get(remote.id)?.[0]?.[1]) || null;
        // Abort only if Drive itself moved the file to a different path since baseline was recorded!
        if (baseline?.sourcePath && nfc(baseline.sourcePath) !== nfc(remote.path)) {
          if (move.rawMove) removeMoveOp(move.rawMove);
          continue;
        }
        if (!baseline && !move.discoveredByIdentity && !move.rawMove) {
          if (move.rawMove) removeMoveOp(move.rawMove);
          continue;
        }
        const existingTargetRemote = remoteByLocalKey.get(move.newPath.normalize("NFC").toLowerCase());
        // Case-only file renames match their own Drive ID — never self-collide with target_already_exists.
        if (existingTargetRemote && existingTargetRemote.id !== remote.id) {
          // If the destination already holds an identical copy (matching MD5), trash the duplicate source automatically.
          const dstMd5 = typeof existingTargetRemote.revision?.md5Checksum === "string" ? existingTargetRemote.revision.md5Checksum.toLowerCase() : "";
          const srcMd5 = typeof remote.revision?.md5Checksum === "string" ? remote.revision.md5Checksum.toLowerCase() : "";
          if (dstMd5 && srcMd5 && dstMd5 === srcMd5 && remote.revision?.version) {
            try {
              await syncCall(identity, {}, {
                action: "trash",
                fileId: remote.id,
                bindingRevision: listing.bindingRevision,
                requestId: safeRandomUuid(),
                expectedVersion: String(remote.revision.version),
              });
              forget(desiredOldPath);
              handledMoveIds.add(remote.id);
              deferredStructureIds.add(remote.id);
              counts.trashedRemote++;
              emit("trashed_remote", remote, desiredOldPath, { reason: "merged_duplicate_source" });
              if (move.rawMove) removeMoveOp(move.rawMove);
              continue;
            } catch { /* Fall through safely to deferred conflict */ }
          }
          // Target already exists on Drive with differing content: NEVER let Step 3 re-download oldPath!
          handledMoveIds.add(remote.id);
          deferredStructureIds.add(remote.id);
          deferredStructureLocalPaths.add(move.newPath);
          counts.conflicts++;
          emit("conflict", remote, move.newPath, { reason: "target_already_exists", fromPath: desiredOldPath });
          if (move.rawMove) removeMoveOp(move.rawMove);
          continue;
        }
        try {
          const preMoveVersion = String(remote.revision.version);
          const movedRes = await syncCall(identity, {}, {
            action: "move", fileId: remote.id, path: move.relTarget,
            bindingRevision: listing.bindingRevision, requestId: safeRandomUuid(),
            expectedVersion: preMoveVersion,
          });
          remoteByLocalKey.delete(desiredOldPath.normalize("NFC").toLowerCase());
          remote.path = movedRes.file?.path || move.relTarget;
          remote[wirePath] = drivePayload(listing, {path:remote.path}).path;
          if (movedRes.revision?.version) remote.revision = movedRes.revision;
          remoteByLocalKey.set(move.newPath.normalize("NFC").toLowerCase(), remote);
          if (move.oldPath !== move.newPath) forget(move.oldPath);
          if (desiredOldPath !== move.newPath) forget(desiredOldPath);
          if (baseline) {
            // Move-Version Atomicity: only advance baseline.version if remote content matched baseline before the move!
            const remoteUnchangedBeforeMove = !baseline.version || String(baseline.version) === preMoveVersion;
            remember(move.newPath, {
              ...baseline, bindingRevision: listing.bindingRevision,
              version: remoteUnchangedBeforeMove ? String(remote.revision.version) : String(baseline.version),
              sourcePath: remote.path, canEdit: true,
            });
          } else {
            const movedBytes = await vault.readBinary(targetFile);
            const movedSha = await hashBytes(movedBytes);
            remember(move.newPath, {
              userId: identity.userId, fileId: remote.id, bindingRevision: listing.bindingRevision,
              version: String(remote.revision.version), sha256: movedSha, remoteSha256: movedSha,
              kind: remote.kind, canEdit: true, sourcePath: remote.path, propsVersion: 3, ...statMeta(targetFile),
            });
          }
          handledMoveIds.add(remote.id);
          counts.movedRemote++;
          emit("moved_remote", remote, move.newPath, { sourcePath: remote.path });
          if (move.rawMove) removeMoveOp(move.rawMove);
        } catch (moveErr) {
          // NEVER roll back or re-download locally moved files on a failed push! Defer instead so user's structure stays intact with zero duplicates.
          handledMoveIds.add(remote.id);
          deferredStructureIds.add(remote.id);
          deferredStructureLocalPaths.add(move.newPath);
          counts.skipped++;
          emit("skipped", remote, move.newPath, { reason: moveErr?.code || "move_failed" });
        }
      }

      // 1D-A) Atomic trash for explicitly deleted (or moved-out) folders:
      // Empty folders trash immediately with onlyIfEmpty: true; non-empty folders trash atomically (top-down,
      // onlyIfEmpty: false) ONLY when confirmed (allowBulkTrash || op.confirmed) and never drop queued intent on error!
      const confirmedDeleteOps = validFolderOps
        .filter(op => op.kind === "delete_folder" && op.folderId)
        .sort((a, b) => (a.relOld || "").split("/").length - (b.relOld || "").split("/").length);
      const trashedFolderPrefixes = [];
      const freezeFolderSubtree = (relPrefix, reason = "pending_delete_confirm") => {
        const prefKey = nfc(relPrefix).normalize("NFC").toLowerCase();
        for (const f of files) {
          const fk = nfc(f.path).normalize("NFC").toLowerCase();
          if (fk === prefKey || fk.startsWith(prefKey + "/")) {
            handledMoveIds.add(f.id);
            deferredStructureIds.add(f.id);
            deferredStructureLocalPaths.add(joinPrefix(f.path));
            counts.deferred++;
            emit("deferred", f, joinPrefix(f.path), { reason });
          }
        }
      };
      for (const op of confirmedDeleteOps) {
        if (isCancelled()) break;
        const opKey = nfc(op.relOld).normalize("NFC").toLowerCase();
        const childFiles = files.filter(f => {
          const fk = nfc(f.path).normalize("NFC").toLowerCase();
          return fk === opKey || fk.startsWith(opKey + "/");
        });
        const hasRemoteChildren = childFiles.length > 0 || remoteFolders.some(rf => {
          if (!rf?.path || rf.id === op.folderId) return false;
          const rk = nfc(rf.path).normalize("NFC").toLowerCase();
          return rk.startsWith(opKey + "/");
        });
        if (trashedFolderPrefixes.some(p => opKey === p || opKey.startsWith(p + "/"))) {
          forgetFolder(op.path);
          removeFolderOp(op);
          continue;
        }
        if (hasRemoteChildren && !allowBulkTrash && !op.confirmed) {
          freezeFolderSubtree(op.relOld, "pending_delete_confirm");
          continue;
        }
        if (hasRemoteChildren && childFiles.some(f => {
          const le = findLocalEntry(joinPrefix(f.path));
          return le instanceof TFile && isEditorDirty(le);
        })) {
          freezeFolderSubtree(op.relOld, "open_editor");
          continue;
        }
        try {
          const trashedRes = await syncCall(identity, {}, {
            action: "trash_folder",
            fileId: op.folderId,
            bindingRevision: listing.bindingRevision,
            requestId: safeRandomUuid(),
            onlyIfEmpty: !hasRemoteChildren,
          });
          if (trashedRes.trashed) {
            trashedFolderPrefixes.push(opKey);
            counts.foldersTrashedRemote++;
            counts.trashedRemote++;
            forgetFolder(op.path);
            for (const f of childFiles) {
              handledMoveIds.add(f.id);
              deferredStructureIds.add(f.id);
              forget(joinPrefix(f.path));
              consumeDelete(f.id);
              counts.trashedRemote++;
              emit("trashed_remote", f, joinPrefix(f.path), { viaFolderTrash: op.relOld });
            }
            emit("trashed_folder_remote", { id: op.folderId, path: op.relOld, kind: "folder" }, op.path);
            removeFolderOp(op);
          } else {
            // Skipped not_empty or declined: KEEP queued and freeze children so Step 3 never resurrects them!
            freezeFolderSubtree(op.relOld, "pending_delete_confirm");
          }
        } catch (err) {
          if (err?.code === "TRASHED" || err?.code === "NOT_FOUND" || err?.code === "FILE_NOT_FOUND" || err?.code === "OUTSIDE_VAULT") {
            trashedFolderPrefixes.push(opKey);
            counts.foldersTrashedRemote++;
            counts.trashedRemote++;
            forgetFolder(op.path);
            for (const f of childFiles) {
              handledMoveIds.add(f.id);
              deferredStructureIds.add(f.id);
              forget(joinPrefix(f.path));
              consumeDelete(f.id);
            }
            emit("trashed_folder_remote", { id: op.folderId, path: op.relOld, kind: "folder" }, op.path);
            removeFolderOp(op);
          } else {
            // Transient error: NEVER drop queued delete_folder or resurrect its children!
            freezeFolderSubtree(op.relOld, "pending_delete_confirm");
          }
        }
      }
      var _extraEmptyFolderDeletes = extraEmptyFolderDeletes;
    } else if (effectiveMoveById.size > 0 || activeDeleteFolderPrefixes.length > 0) {
      // Read-only / non-push / bindingTransition with pending folder deletes or moves: freeze children completely!
      for (const m of effectiveMoveById.values()) {
        handledMoveIds.add(m.fileId);
        deferredStructureIds.add(m.fileId);
        deferredStructureLocalPaths.add(m.newPath);
        counts.deferred++;
        emit("deferred_structure", remoteById.get(m.fileId) || null, m.newPath, { reason: "local_structure_pending" });
      }
      for (const op of validFolderOps) {
        if (op.kind === "delete_folder" && op.relOld) {
          const delPref = op.relOld.normalize("NFC").toLowerCase();
          for (const file of files) {
            if (handledMoveIds.has(file.id)) continue;
            const fk = nfc(file.path).normalize("NFC").toLowerCase();
            if (fk === delPref || fk.startsWith(delPref + "/")) {
              handledMoveIds.add(file.id);
              deferredStructureIds.add(file.id);
              deferredStructureLocalPaths.add(joinPrefix(file.path));
              counts.deferred++;
              emit("deferred", file, joinPrefix(file.path), { reason: "pending_delete_confirm" });
            }
          }
        }
      }
    }

    // 2) Process Drive-side moves/renames (and clean zero-duplicate structureMode === "revert") before per-file download/upload.
    const moveJobs = [];
    for (const file of files) {
      if (isCancelled() || handledMoveIds.has(file.id) || deferredStructureIds.has(file.id)) continue;
      const desiredPath = joinPrefix(file.path);
      const trackedList = (trackedById.get(file.id) || []).filter(([p]) => findLocalEntry(p) instanceof TFile);
      if (trackedList.length > 1) {
        counts.conflicts++;
        emit("conflict", file, desiredPath, { reason: "duplicate_binding" });
        continue;
      }
      let [oldPath, oldBase] = trackedList[0] || [];
      if (!oldPath && structureMode === "revert") {
        const revCand = revertCandidatesById.get(file.id);
        if (revCand?.newPath && findLocalEntry(revCand.newPath) instanceof TFile) {
          oldPath = revCand.newPath;
          oldBase = lookupNfc(oldPath) || lookupNfc(desiredPath) || null;
        }
      }
      if (!oldPath || nfc(oldPath) === nfc(desiredPath)) continue;
      // CRITICAL: Only treat as a Drive-side move if Drive's path actually changed from oldBase.sourcePath
      // (or if user explicitly requested structureMode === "revert")!
      if (structureMode !== "revert" && (!oldBase?.sourcePath || nfc(oldBase.sourcePath) === nfc(file.path))) {
        deferredStructureIds.add(file.id);
        deferredStructureLocalPaths.add(oldPath);
        counts.deferred++;
        emit("deferred_structure", file, oldPath, { reason: "local_structure_pending" });
        continue;
      }
      const oldFile = findLocalEntry(oldPath);
      if (!(oldFile instanceof TFile)) continue;
      if (isEditorDirty(oldFile)) {
        counts.deferred++;
        emit("deferred", file, oldPath, { reason: "open_editor" });
        continue;
      }
      moveJobs.push({ file, desiredPath, oldPath, oldBase, oldFile });
    }
    if (moveJobs.length > 0) {
      let moveDone = 0;
      report(0, moveJobs.length, "restructure", moveJobs[0]?.desiredPath || null);
      for (const job of moveJobs) {
        if (isCancelled()) break;
        const { file, desiredPath, oldPath, oldBase, oldFile } = job;
        if (moveDone > 0 && moveDone % 6 === 0 && typeof setTimeout === "function") {
          await new Promise(resolve => setTimeout(resolve, 0));
          if (isCancelled()) break;
        }
        report(moveDone, moveJobs.length, "restructure", desiredPath);
        try {
          const localBytes = await vault.readBinary(oldFile);
          const localHash = await hashBytes(localBytes);
          const displaced = findLocalEntry(desiredPath);
          if (displaced instanceof TFile) {
            const dispBytes = await vault.readBinary(displaced);
            const dispHash = await hashBytes(dispBytes);
            if (dispHash !== localHash) {
              const backup = await writeArchiveBackup(file.path, dispBytes, "conflicts");
              counts.backups.push({ path: desiredPath, backupPath: backup, reason: "remote_move_displaced" });
            }
            await removeLocal(displaced);
          }
          const parentOfOld = oldPath.includes("/") ? oldPath.slice(0, oldPath.lastIndexOf("/")) : "";
          let unmodified = Boolean(
            (oldBase?.sha256 && localHash === oldBase.sha256) ||
            (oldBase?.remoteSha256 && localHash === oldBase.remoteSha256),
          );
          if (!unmodified && file.revision?.md5Checksum) {
            unmodified = md5Hex(localBytes) === String(file.revision.md5Checksum).toLowerCase();
          }
          let downloadedRemote = null;
          if (!unmodified && structureMode === "revert" && !oldBase) {
            downloadedRemote = await downloadRemoteBytes(file);
            if (localHash === downloadedRemote.sha256) {
              unmodified = true;
            } else if (isTextKind(file.kind) && isMdPath(desiredPath)) {
              try {
                const localNorm = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(localBytes).replace(/\r\n?/g, "\n");
                const remoteNorm = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(downloadedRemote.data).replace(/\r\n?/g, "\n");
                const injectedNorm = applyMdProps(desiredPath, remoteNorm, file.id, { fallbackText: localNorm }).text.replace(/\r\n?/g, "\n");
                if (localNorm === remoteNorm || localNorm === injectedNorm) unmodified = true;
              } catch {}
            }
          }
          if (unmodified) {
            await renameLocal(oldFile, desiredPath);
            forget(oldPath);
            const nextFileObj = vault.getAbstractFileByPath(desiredPath) || oldFile;
            remember(desiredPath, {
              ...(oldBase || {}),
              userId: identity.userId,
              fileId: file.id,
              bindingRevision: listing.bindingRevision,
              version: String(downloadedRemote?.revision?.version || oldBase?.version || file.revision?.version || "1"),
              sha256: localHash,
              remoteSha256: downloadedRemote?.sha256 || oldBase?.remoteSha256 || localHash,
              kind: file.kind,
              canEdit: Boolean(listing.canEdit),
              sourcePath: file.path,
              propsVersion: 3,
              ...statMeta(nextFileObj),
            });
            if (parentOfOld) revertedFromDirs.push(parentOfOld);
            counts.movedLocal++;
            emit("moved_local", file, desiredPath, { fromPath: oldPath });
          } else {
            // Drive moved file (or revert) while local edited: Drive wins, local draft archived safely, oldPath removed (zero duplicates).
            const backup = await writeArchiveBackup(oldPath, localBytes, "conflicts");
            const remote = downloadedRemote || await downloadRemoteBytes(file);
            const synced = await writeSyncedFile(desiredPath, remote.data, isTextKind(file.kind), file.id);
            await removeLocal(oldFile);
            forget(oldPath);
            remember(desiredPath, {
              userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
              version: remote.revision.version, sha256: synced.writtenSha256, remoteSha256: remote.sha256, kind: file.kind,
              canEdit: Boolean(listing.canEdit), sourcePath: file.path, propsVersion: 3, ...statMeta(synced.fileObj),
            });
            if (parentOfOld) revertedFromDirs.push(parentOfOld);
            counts.archivedConflicts++;
            counts.backups.push({ path: desiredPath, backupPath: backup, reason: "remote_move" });
            emit("archived_conflict", file, desiredPath, { backupPath: backup, reason: "remote_move" });
          }
        } catch (error) {
          if (error?.code === "AUTH_REQUIRED" || error?.code === "ROOT_BINDING_CHANGED") throw error;
          counts.skipped++;
          emit("skipped", file, desiredPath, { reason: error?.code || "move_failed" });
        } finally {
          report(++moveDone, moveJobs.length, "restructure", desiredPath);
        }
      }
    }

    // 3) Reconcile Drive files with O(1) stat fast-skip for unchanged files (only delta files are read/hashed/synced!).
    const deleteByFileId = new Map();
    if (!bindingTransition) {
      for (const d of (Array.isArray(pendingDeletes) ? pendingDeletes : [])) {
        if (!d?.fileId) continue;
        // Prune deletes for files that are already gone from Google Drive so bulk-delete warnings never loop.
        // A partial listing proves nothing, so the intent is kept until a complete one.
        if (!remoteById.has(d.fileId)) {
          if (!listing.partial) consumeDelete(d.fileId);
          continue;
        }
        deleteByFileId.set(d.fileId, d);
      }
    }
    // v1.17.6: deletes held through a binding transition, and tracked files whose local copy was moved out of the
    // sync root (folder dragged to the vault root). Neither may be downloaded back into the root.
    const heldDeleteIds = new Set();
    if (bindingTransition) {
      for (const d of (Array.isArray(pendingDeletes) ? [...pendingDeletes] : [])) {
        if (!d?.fileId) continue;
        // Still in the (new) binding: hold it. Gone with the old root: nothing left to delete.
        if (remoteById.has(d.fileId)) heldDeleteIds.add(d.fileId);
        else if (!listing.partial) consumeDelete(d.fileId);
      }
    }
    const detachedById = new Map();
    for (const [trackedPath, row] of effectiveEntries) {
      if (row?.userId !== identity.userId || row?.kind === "platform" || !row?.fileId) continue;
      if (stripPrefix(trackedPath) !== null || isReservedSystemPath(trackedPath)) continue;
      if (vault.getAbstractFileByPath(trackedPath) instanceof TFile) detachedById.set(row.fileId, trackedPath);
    }
    // Honour a delete intent even when Drive bumped the version for metadata only; refuse when someone else
    // changed the bytes since our baseline (unless the user confirmed a bulk delete).
    async function trashForDeleteIntent(file, delIntent, known) {
      const baselineSha = known?.remoteSha256 || delIntent?.remoteSha256 || known?.sha256 || delIntent?.sha256 || "";
      const sameBytes = remote => allowBulkTrash || (SHA.test(baselineSha) && remote?.sha256 === baselineSha);
      let version = String(file.revision?.version || "");
      const versionMatches = version === String(delIntent?.version || "") || (known && version === String(known.version || ""));
      if (!allowBulkTrash && !versionMatches) {
        let remote;
        try { remote = await downloadRemoteBytes(file); }
        catch (err) { if (GONE_CODES.has(err?.code)) return "trashed"; throw err; }
        if (!sameBytes(remote)) return "edited";
        version = String(remote.revision?.version || version);
      }
      for (let attempt = 0; ; attempt++) {
        try {
          await syncCall(identity, {}, {
            action: "trash", fileId: file.id, bindingRevision: listing.bindingRevision,
            requestId: safeRandomUuid(), expectedVersion: version,
          });
          return "trashed";
        } catch (err) {
          if (GONE_CODES.has(err?.code)) return "trashed";
          if (err?.code !== "REVISION_CONFLICT" || attempt > 0) throw err;
          let fresh;
          try { fresh = await syncCall(identity, { file: file.id, revision: listing.bindingRevision }); }
          catch (probeErr) { if (GONE_CODES.has(probeErr?.code)) return "trashed"; throw probeErr; }
          const freshVer = String(fresh?.revision?.version || "");
          if (!VERSION.test(freshVer)) throw err;
          if (!sameBytes(fresh)) return "edited";
          version = freshVer;
        }
      }
    }
    const deltaFiles = [];
    for (const file of files) {
      if (deferredStructureIds.has(file.id)) {
        counts.deferred++;
        continue;
      }
      const localPath = joinPrefix(file.path);
      if (isLegacyRemoteFlightClubPath(file.path, prefix, rawRemoteFiles) || isLegacyFlightClubSubtree(localPath, prefix, rawRemoteFiles)) {
        counts.skipped++;
        emit("skipped", file, localPath, { reason: "legacy_flightclub_guarded" });
        continue;
      }
      if (!validPath(nfc(localPath))) {
        counts.conflicts++;
        emit("conflict", file, localPath, { reason: "path_collision" });
        continue;
      }
      const existing = findLocalEntry(localPath);
      const trackKeyPath = existing instanceof TFile ? existing.path : localPath;
      const knownRaw = bootstrapVault ? null : (lookupNfc(trackKeyPath) || lookupNfc(localPath));
      const known = knownRaw?.userId === identity.userId && knownRaw.kind !== "platform" && knownRaw.fileId === file.id ? knownRaw : null;
      if (known && existing instanceof TFile && deleteByFileId.delete(file.id)) {
        consumeDelete(file.id);
      }
      const delIntent = bootstrapVault ? null : deleteByFileId.get(file.id);
      if (
        existing instanceof TFile &&
        known &&
        !delIntent &&
        !isEditorDirty(existing) &&
        String(file.revision?.version) === String(known.version) &&
        Number.isFinite(existing.stat?.mtime) &&
        Number.isFinite(existing.stat?.size) &&
        known.localMtime === existing.stat.mtime &&
        known.localSize === existing.stat.size &&
        (known.propsVersion === 3 || !isMdPath(localPath))
      ) {
        const remoteSha = known.remoteSha256 || known.sha256;
        if (known.bindingRevision !== listing.bindingRevision || known.canEdit !== Boolean(listing.canEdit) || known.sourcePath !== file.path || known.remoteSha256 !== remoteSha) {
          remember(trackKeyPath, { ...known, remoteSha256: remoteSha, bindingRevision: listing.bindingRevision, canEdit: Boolean(listing.canEdit), sourcePath: file.path });
        }
        counts.unchanged++;
        counts.fastSkipped++;
        emit("unchanged", file, trackKeyPath, { fast: true });
        continue;
      }
      deltaFiles.push({ file, localPath: trackKeyPath });
    }

    const trashBatchAllowed = deleteByFileId.size <= (Number.isFinite(safetyGatePolicy?.maxRemoteDeleteFloor) ? safetyGatePolicy.maxRemoteDeleteFloor : 10) || allowBulkTrash;
    let next = 0, fatal;
    const driveProgress = createProgressTracker({
      total: deltaFiles.length,
      phase: "drive",
      throttleMs: 0,
      onProgress: (st) => {
        report(st.completed, st.total, st.phase, st.activePath);
        if (typeof onProgress === "function") {
          try { onProgress(st); } catch {}
        }
      },
    });
    driveProgress.step(deltaFiles[0]?.localPath || null, "syncing");
    await Promise.all(Array.from({ length: Math.min(4, Math.max(1, deltaFiles.length)) }, async () => {
      while (!fatal && next < deltaFiles.length && !isCancelled()) {
        const { file, localPath } = deltaFiles[next++];
        const leaseKey = file.id || localPath;
        let leaseAcquired = false;
        driveProgress.step(localPath, "syncing");
        try {
          sameIdentity(identity);
          runCancel.throwIfCancelled();
          if (activeTransport.isQuarantined(leaseKey)) {
            counts.skipped++;
            emit("skipped", file, localPath, { reason: "quarantined" });
            continue;
          }
          const existing = findLocalEntry(localPath);
          const knownRaw = bootstrapVault ? null : lookupNfc(localPath);
          const known = knownRaw?.userId === identity.userId && knownRaw.kind !== "platform" && knownRaw.fileId === file.id ? knownRaw : null;
          const delIntent = bootstrapVault ? null : deleteByFileId.get(file.id);

          if (existing && !(existing instanceof TFile)) {
            counts.conflicts++;
            emit("conflict", file, localPath, { reason: "path_collision" });
            continue;
          }

          const liveProtected = isActiveLiveFile(localPath) || leases.isLiveProtected(file.id) || leases.isLiveProtected(localPath);
          if (liveProtected && !(!existing && delIntent && structureMode === "push")) {
            counts.deferred++;
            emit("deferred", file, localPath, { reason: "active_live_session" });
            continue;
          }
          leaseAcquired = leases.acquire(leaseKey, "bg-sync");
          if (!leaseAcquired) {
            counts.deferred++;
            emit("deferred", file, localPath, { reason: "active_live_session" });
            continue;
          }
          if (!existing) {
            if (isUnderActiveDeleteFolder(file.path)) {
              counts.deferred++;
              emit("deferred", file, localPath, { reason: "pending_delete_confirm" });
              continue;
            }
            if (heldDeleteIds.has(file.id)) {
              counts.deferred++;
              emit("deferred", file, localPath, { reason: "pending_delete_confirm" });
              continue;
            }
            const movedTo = detachedById.get(file.id);
            if (movedTo && structureMode !== "revert") {
              counts.deferred++;
              emit("deferred", file, localPath, { reason: "moved_outside_sync_root", movedTo });
              continue;
            }
            if (delIntent) {
              if (structureMode === "defer" || structureMode === "prompt") {
                counts.deferred++;
                emit("deferred", file, localPath, { reason: "pending_delete_confirm" });
                continue;
              }
              if (pushLocal && listing.canEdit) {
                if (!trashBatchAllowed) {
                  counts.conflicts++;
                  emit("conflict", file, localPath, { reason: "bulk_trash_confirm" });
                  continue;
                }
                // v1.17.6: an explicit delete is never turned into a download. Either it is trashed (also when Drive
                // only bumped the version) or, if someone else changed the bytes, it waits for the user.
                const outcome = await trashForDeleteIntent(file, delIntent, known);
                if (outcome === "trashed") {
                  forget(localPath);
                  consumeDelete(file.id);
                  counts.trashedRemote++;
                  emit("trashed_remote", file, localPath);
                  continue;
                }
                counts.conflicts++;
                emit("conflict", file, localPath, { reason: "trash_remote_edited" });
                continue;
              }
            }
            let preDownloaded = null, restoredReason = null;
            // v1.17.11: recover uncaptured local deletes even on periodic pull (pushLocal: false) and "Оновити з Drive",
            // so deleted files NEVER resurrect unless Drive has a newer edit or the user explicitly chose "revert".
            if (!delIntent && known && listing.canEdit && structureMode !== "revert") {
              // v1.17.6 root cause of #16: tracked + missing locally + no captured intent used to mean "new on Drive".
              const baselineSha = known.remoteSha256 || known.sha256 || "";
              let unchanged = String(file.revision?.version) === String(known.version);
              if (!unchanged) {
                preDownloaded = await downloadRemoteBytes(file);
                unchanged = SHA.test(baselineSha) && preDownloaded.sha256 === baselineSha;
              }
              if (unchanged) {
                recordDelete({
                  fileId: file.id, path: localPath, sourcePath: known.sourcePath || file.path,
                  bindingRevision: listing.bindingRevision,
                  version: String(preDownloaded?.revision?.version || file.revision?.version || known.version),
                  sha256: known.sha256, remoteSha256: baselineSha, deletedAt: Date.now(), recovered: true,
                });
                counts.deferred++;
                emit("deferred", file, localPath, { reason: "pending_delete_confirm", recovered: true });
                continue;
              }
              restoredReason = "restored_remote_edit";
            }
            const remote = preDownloaded || await downloadRemoteBytes(file);
            const synced = await writeSyncedFile(localPath, remote.data, isTextKind(file.kind), file.id);
            const healed = await tryAutoHealRemoteMd(remote, file, localPath, synced.writtenSha256, synced.healedText);
            remember(localPath, {
              userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
              version: healed.version, sha256: synced.writtenSha256, remoteSha256: healed.remoteSha256, kind: file.kind,
              canEdit: Boolean(listing.canEdit), sourcePath: file.path, propsVersion: 3, ...statMeta(synced.fileObj),
            });
            if (delIntent) consumeDelete(file.id);
            counts.downloaded++; counts.saved++;
            const update = summarizeUpdate(null, synced.healedText ? encoder.encode(synced.healedText) : remote.data, localPath, file.kind);
            emit("saved", file, localPath, { reason: healed.pushed ? "google_docs_yaml_healed" : (restoredReason || "remote_new"), ...(bindingTransition ? { bindingTransition: true } : {}), actionDetails: update?.changes, actionExcerpts: update?.excerpts });
            continue;
          }

          if (isEditorDirty(existing)) {
            counts.deferred++;
            emit("deferred", file, localPath, { reason: "open_editor" });
            continue;
          }

          const localBytes = await vault.readBinary(existing);
          const localHash = await hashBytes(localBytes);
          const localMd5 = md5Hex(localBytes);
          let localNormText = null;
          let localNormSha = null;
          if (isTextKind(file.kind)) {
            try {
              const rawText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(localBytes);
              localNormText = rawText.replace(/\r\n?/g, "\n");
              localNormSha = localNormText === rawText ? localHash : await hashBytes(encoder.encode(localNormText));
            } catch {}
          }

          if (!known) {
            // Pre-existing local file with lost/missing baseline: adopt if equal, else Drive wins with archive backup.
            if (localMd5 && file.revision?.md5Checksum && localMd5 === String(file.revision.md5Checksum).toLowerCase()) {
              const ensured = await ensureExistingMdProps(existing, localPath, localBytes, localHash, file.id);
              remember(localPath, {
                userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
                version: String(file.revision.version), sha256: ensured.sha256, remoteSha256: localHash, kind: file.kind,
                canEdit: Boolean(listing.canEdit), sourcePath: file.path,
                ...(ensured.deferred ? {} : { propsVersion: 3 }), ...statMeta(ensured.fileObj),
              });
              counts.unchanged++;
              emit("unchanged", file, localPath, { reason: "adopted_md5" });
              continue;
            }
            const remote = await downloadRemoteBytes(file);
            const remoteNormText = isTextKind(file.kind)
              ? (() => { try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(remote.data).replace(/\r\n?/g, "\n"); } catch { return null; } })()
              : null;
            const binaryRawMd5Equal = !isTextKind(file.kind) && localMd5 && localMd5 === md5Hex(remote.data);
            if (localHash === remote.sha256 || binaryRawMd5Equal || (localNormText !== null && remoteNormText !== null && localNormText === remoteNormText)) {
              const ensured = await ensureExistingMdProps(existing, localPath, localBytes, localHash, file.id);
              remember(localPath, {
                userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
                version: remote.revision.version, sha256: ensured.sha256, remoteSha256: remote.sha256, kind: file.kind,
                canEdit: Boolean(listing.canEdit), sourcePath: file.path,
                ...(ensured.deferred ? {} : { propsVersion: 3 }), ...statMeta(ensured.fileObj),
              });
              counts.unchanged++;
              emit("unchanged", file, localPath, { reason: binaryRawMd5Equal ? "adopted_md5" : "adopted" });
              continue;
            }
            // Check if local already has injected YAML and matches Drive bytes when injected (LF-normalized),
            // including checkpoint copies where only system drive_url/site_url changed to the new fileId.
            if (isMdPath(localPath) && remoteNormText !== null) {
              const remoteInjected = applyMdProps(localPath, remoteNormText, file.id, { fallbackText: localNormText });
              const remoteInjectedNorm = remoteInjected.text.replace(/\r\n?/g, "\n");
              const remoteInjectedSha = await hashBytes(encoder.encode(remoteInjectedNorm));
              if (remoteInjectedSha === localHash || (localNormSha && remoteInjectedSha === localNormSha) || (localNormText !== null && localNormText === remoteInjectedNorm)) {
                remember(localPath, {
                  userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
                  version: remote.revision.version, sha256: localHash, remoteSha256: remote.sha256, kind: file.kind,
                  canEdit: Boolean(listing.canEdit), sourcePath: file.path, propsVersion: 3, ...statMeta(existing),
                });
                counts.unchanged++;
                emit("unchanged", file, localPath, { reason: "adopted_with_props" });
                continue;
              }
              if (localNormText !== null) {
                const localReboundNorm = applyMdProps(localPath, localNormText, file.id).text.replace(/\r\n?/g, "\n");
                if (localReboundNorm === remoteInjectedNorm || normalizeMdForAdoptCompare(localNormText) === normalizeMdForAdoptCompare(remoteNormText)) {
                  const reboundBytes = encoder.encode(remoteInjectedNorm);
                  const reboundFile = await writeLocalBytes(
                    localPath,
                    reboundBytes.buffer.slice(reboundBytes.byteOffset, reboundBytes.byteOffset + reboundBytes.byteLength),
                    true,
                  );
                  remember(localPath, {
                    userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
                    version: remote.revision.version, sha256: remoteInjectedSha, remoteSha256: remote.sha256, kind: file.kind,
                    canEdit: Boolean(listing.canEdit), sourcePath: file.path, propsVersion: 3, ...statMeta(reboundFile),
                  });
                  counts.unchanged++;
                  emit("unchanged", file, localPath, { reason: "adopted_rebound_props" });
                  continue;
                }
              }
            }
            if (extOf(localPath) === "canvas" && localNormText !== null && remoteNormText !== null) {
              if (canvasContentEquals(localNormText, remoteNormText, { stripMediaUrl: true, ignoreOrder: true })) {
                cacheCanvasText(file.id, localPath, remoteNormText);
                const cMeta = await canvasMetaPatch(localPath, remoteNormText);
                remember(localPath, {
                  userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
                  version: remote.revision.version, sha256: localHash, remoteSha256: remote.sha256, kind: file.kind,
                  canEdit: Boolean(listing.canEdit), sourcePath: file.path, propsVersion: 3, ...cMeta, ...statMeta(existing),
                });
                counts.unchanged++;
                emit("unchanged", file, localPath, { reason: "adopted_canvas" });
                continue;
              }
            }
            if (isEditorDirty(existing)) {
              counts.deferred++;
              emit("deferred", file, localPath, { reason: "open_editor" });
              continue;
            }
            // INV-3 (M4b): NEVER silently overwrite an untracked .canvas with fewer nodes or bury local work in hidden Sync Archive!
            if (extOf(localPath) === "canvas" && localNormText !== null && remoteNormText !== null) {
              const cleanLocal = readCanvas(localNormText) ? localNormText : (sanitizeCanvasJson(localNormText)?.text ?? localNormText);
              const mono = checkCanvasMonotonicity(cleanLocal, remoteNormText);
              if (mono.shrunk || mono.parseError) {
                const unionMerged = mergeCanvasUnion(cleanLocal, remoteNormText);
                if (unionMerged && pushLocal && listing.canEdit) {
                  try {
                    const unionBytes = encoder.encode(unionMerged);
                    const unionSha = await hashBytes(unionBytes);
                    const upd = await syncCall(identity, {}, {
                      action: "update", fileId: file.id, bindingRevision: listing.bindingRevision,
                      requestId: safeRandomUuid(), format: "canvas",
                      expectedVersion: String(remote.revision.version), expectedSha256: remote.sha256,
                      content: unionMerged,
                    });
                    const fileObj = await writeLocalBytes(localPath, unionBytes.buffer.slice(unionBytes.byteOffset, unionBytes.byteOffset + unionBytes.byteLength), true, { fileId: file.id, version: String(upd?.revision?.version || remote.revision.version), prevDiskSha: localHash, reason: "canvas_adopt_union" });
                    cacheCanvasText(file.id, localPath, unionMerged);
                    const cMeta = await canvasMetaPatch(localPath, unionMerged);
                    remember(localPath, {
                      userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
                      version: String(upd?.revision?.version || remote.revision.version), sha256: unionSha, remoteSha256: upd?.contentSha256 || unionSha,
                      kind: file.kind, canEdit: true, sourcePath: file.path, propsVersion: 3, ...cMeta, ...statMeta(fileObj),
                    });
                    counts.uploaded++;
                    emit("uploaded", file, localPath, { reason: "canvas_adopt_union" });
                    continue;
                  } catch {}
                }
                const { conflictPath } = await safeIo.writeVisibleConflictCopy(localPath, remoteNormText, { tag: "conflict-remote" });
                counts.archivedConflicts++;
                counts.conflicts++;
                counts.backups.push({ path: localPath, backupPath: conflictPath, reason: "canvas_adopt_conflict_copy" });
                emit("archived_conflict", file, localPath, { backupPath: conflictPath, conflictPath, reason: "canvas_adopt_conflict_copy" });
                continue;
              }
            }
            const backup = await writeArchiveBackup(file.path, localBytes, "adopted");
            const synced = await writeSyncedFile(localPath, remote.data, isTextKind(file.kind), file.id, { fallbackText: localNormText, version: remote.revision.version, prevDiskSha: localHash, reason: "drive_wins_adopt", allowShrink: extOf(localPath) !== "canvas" });
            const healed = await tryAutoHealRemoteMd(remote, file, localPath, synced.writtenSha256, synced.healedText);
            remember(localPath, {
              userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
              version: healed.version, sha256: synced.writtenSha256, remoteSha256: healed.remoteSha256, kind: file.kind,
              canEdit: Boolean(listing.canEdit), sourcePath: file.path, propsVersion: 3,
              ...(synced.canvasCanonicalSha256 ? { canvasCanonicalSha256: synced.canvasCanonicalSha256 } : {}),
              ...(Number.isFinite(synced.committedNodeCount) ? { committedNodeCount: synced.committedNodeCount } : {}),
              ...statMeta(synced.fileObj),
            });
            counts.archivedConflicts++;
            counts.backups.push({ path: localPath, backupPath: backup, reason: "drive_wins_adopt" });
            emit("archived_conflict", file, localPath, { backupPath: backup, reason: "drive_wins_adopt" });
            continue;
          }

          let localMatchesKnown = localHash === known.sha256 || (localNormSha && localNormSha === known.sha256) ||
            (known.remoteSha256 && (localHash === known.remoteSha256 || (localNormSha && localNormSha === known.remoteSha256)));
          if (!localMatchesKnown && extOf(localPath) === "canvas" && known.canvasCanonicalSha256 && localNormText !== null) {
            const localCanvasSha = await canvasCanonicalSha(localNormText);
            if (localCanvasSha && localCanvasSha === known.canvasCanonicalSha256) {
              localMatchesKnown = true;
            }
          }
          const localChanged = !localMatchesKnown;
          const remoteChanged = String(file.revision?.version) !== String(known.version);

          if (!localChanged && remoteChanged && localMd5 && file.revision?.md5Checksum &&
            localMd5 === String(file.revision.md5Checksum).toLowerCase()) {
            const ensured = await ensureExistingMdProps(existing, localPath, localBytes, localHash, file.id);
            remember(localPath, {
              ...known, bindingRevision: listing.bindingRevision, version: String(file.revision.version),
              sha256: ensured.sha256, remoteSha256: localHash,
              canEdit: Boolean(listing.canEdit), sourcePath: file.path,
              ...(ensured.deferred ? {} : { propsVersion: 3 }), ...statMeta(ensured.fileObj),
            });
            counts.unchanged++;
            emit("unchanged", file, localPath);
            continue;
          }

          if (!localChanged && !remoteChanged) {
            const ensured = await ensureExistingMdProps(existing, localPath, localBytes, localHash, file.id);
            const remoteSha = known.remoteSha256 || known.sha256;
            const nextPropsVer = ensured.deferred ? known.propsVersion : 3;
            const sm = statMeta(ensured.fileObj);
            if (ensured.changed || known.propsVersion !== nextPropsVer || known.localMtime !== sm.localMtime || known.localSize !== sm.localSize || known.bindingRevision !== listing.bindingRevision || known.canEdit !== Boolean(listing.canEdit) || known.sourcePath !== file.path || known.remoteSha256 !== remoteSha) {
              remember(localPath, { ...known, sha256: ensured.sha256, remoteSha256: remoteSha, bindingRevision: listing.bindingRevision, canEdit: Boolean(listing.canEdit), sourcePath: file.path, ...(nextPropsVer ? { propsVersion: nextPropsVer } : {}), ...sm });
            }
            counts.unchanged++;
            emit("unchanged", file, localPath);
            continue;
          }

          if (!localChanged && remoteChanged) {
            if (docsYamlConflictPending(known, file)) {
              counts.conflicts++;
              emit("conflict", file, localPath, { reason: "docs_yaml_pending" });
              continue;
            }
            const remote = await downloadRemoteBytes(file);
            if (isEditorDirty(existing)) {
              counts.deferred++;
              emit("deferred", file, localPath, { reason: "open_editor" });
              continue;
            }
            if (await archiveIfUnrepairableDocsMd(remote, file, localPath, localNormText, known)) {
              continue;
            }
            // Suppress no-op metadata/version bumps where normalized content (after properties) is already identical locally.
            let identicalRemoteContent = remote.sha256 === localHash;
            if (!identicalRemoteContent && isTextKind(file.kind) && localNormText !== null) {
              try {
                const remoteRawText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(remote.data);
                const remoteNext = isMdPath(localPath)
                  ? applyMdProps(localPath, remoteRawText, file.id, { fallbackText: localNormText }).text
                  : remoteRawText;
                if (
                  remoteNext.replace(/\r\n?/g, "\n") === localNormText ||
                  (extOf(localPath) === "canvas" && canvasContentEquals(remoteRawText, localNormText, { stripMediaUrl: true, ignoreOrder: true }))
                ) {
                  identicalRemoteContent = true;
                  if (extOf(localPath) === "canvas") cacheCanvasText(file.id, localPath, remoteRawText);
                }
              } catch {}
            }
            if (identicalRemoteContent) {
              const cMeta = extOf(localPath) === "canvas" ? await canvasMetaPatch(localPath, localNormText) : {};
              remember(localPath, {
                userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
                version: String(remote.revision.version), sha256: localHash, remoteSha256: remote.sha256, kind: file.kind,
                canEdit: Boolean(listing.canEdit), sourcePath: file.path, propsVersion: 3, ...cMeta, ...statMeta(existing),
              });
              counts.unchanged++;
              emit("unchanged", file, localPath, { reason: "remote_metadata_only" });
              continue;
            }
            let allowCanvasShrink = false;
            if (extOf(localPath) === "canvas" && localNormText !== null) {
              allowCanvasShrink = await canSafelyShrinkCanvas(file.id, localNormText, known, isEditorDirty(existing) || liveProtected);
              let remoteCanvasText = null;
              try { remoteCanvasText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(remote.data); } catch {}
              const mono = remoteCanvasText !== null ? checkCanvasMonotonicity(localNormText, remoteCanvasText) : { shrunk: true, parseError: true };
              if ((mono.shrunk || mono.parseError) && !allowCanvasShrink) {
                const { conflictPath } = await safeIo.writeVisibleConflictCopy(localPath, remoteCanvasText ?? remote.data, { tag: "conflict-remote" });
                counts.archivedConflicts++;
                counts.conflicts++;
                counts.backups.push({ path: localPath, backupPath: conflictPath, reason: "canvas_monotonicity_conflict_copy" });
                emit("archived_conflict", file, localPath, { backupPath: conflictPath, conflictPath, reason: "canvas_monotonicity_conflict_copy" });
                continue;
              }
            }
            const synced = await writeSyncedFile(localPath, remote.data, isTextKind(file.kind), file.id, { fallbackText: localNormText, version: remote.revision.version, prevDiskSha: localHash, reason: "remote_update", allowShrink: extOf(localPath) === "canvas" ? allowCanvasShrink : true });
            const healed = await tryAutoHealRemoteMd(remote, file, localPath, synced.writtenSha256, synced.healedText);
            remember(localPath, {
              userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
              version: healed.version, sha256: synced.writtenSha256, remoteSha256: healed.remoteSha256, kind: file.kind,
              canEdit: Boolean(listing.canEdit), sourcePath: file.path, propsVersion: 3,
              ...(synced.canvasCanonicalSha256 ? { canvasCanonicalSha256: synced.canvasCanonicalSha256 } : {}),
              ...(Number.isFinite(synced.committedNodeCount) ? { committedNodeCount: synced.committedNodeCount } : {}),
              ...statMeta(synced.fileObj),
            });
            counts.downloaded++; counts.saved++;
            const update = summarizeUpdate(localBytes, synced.healedText ? encoder.encode(synced.healedText) : remote.data, localPath, file.kind);
            emit("saved", file, localPath, { reason: healed.pushed ? "google_docs_yaml_healed" : "remote_update", actionDetails: update?.changes, actionExcerpts: update?.excerpts });
            continue;
          }

          if (localChanged && !remoteChanged) {
            if (!pushLocal || !listing.canEdit) {
              counts.dirty++;
              emit("dirty", file, localPath, { reason: listing.canEdit ? "local_changes" : "read_only" });
              continue;
            }
            const updMtime = existing.stat?.mtime ?? 0;
            const updSize = existing.stat?.size ?? -1;
            const updRemoteVer = String(file.revision?.version || "");
            const prevUpdFail = failedUpdates.get(localPath);
            if (prevUpdFail && prevUpdFail.mtime === updMtime && prevUpdFail.size === updSize && prevUpdFail.remoteVer === updRemoteVer && Date.now() < prevUpdFail.retryAfter) {
              counts.skipped++;
              emit("skipped", file, localPath, { reason: prevUpdFail.reason || "update_cooldown" });
              continue;
            }
            const format = formatForExtension(localPath);
            if (!format) {
              counts.skipped++;
              emit("skipped", file, localPath, { reason: "unsupported" });
              continue;
            }
            const ensured = format === "binary" ? { bytes: localBytes, sha256: localHash, changed: false, fileObj: existing }
              : await ensureExistingMdProps(existing, localPath, localBytes, localHash, file.id);
            const uploadBytes = ensured.bytes;
            const uploadSha = ensured.sha256;
            const expectedRemoteSha = known.remoteSha256 || known.sha256;
            if (format === "binary" ? uploadBytes.byteLength > 8_388_608 : uploadBytes.byteLength > 1_048_576) {
              counts.skipped++;
              emit("skipped", file, localPath, { reason: "oversized" });
              continue;
            }
            try {
              let uploadedRes;
              if (format === "binary") {
                uploadedRes = await syncCall(identity, {}, {
                  action: "update", fileId: file.id, bindingRevision: listing.bindingRevision,
                  requestId: safeRandomUuid(), format: "binary",
                  expectedVersion: String(known.version), expectedSha256: expectedRemoteSha,
                  base64: toBase64(uploadBytes),
                }, "drive-device-v1", { "x-fc-binary": "1" });
              } else {
                const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(uploadBytes);
                if (format === "canvas" && typeof isStaleCanvasPush === "function" && isStaleCanvasPush(existing, content, known)) {
                  counts.deferred++;
                  emit("deferred", file, localPath, { reason: "stale_canvas_view_blocked" });
                  continue;
                }
                uploadedRes = await syncCall(identity, {}, {
                  action: "update", fileId: file.id, bindingRevision: listing.bindingRevision,
                  requestId: safeRandomUuid(), format,
                  expectedVersion: String(known.version), expectedSha256: expectedRemoteSha,
                  content,
                });
              }
              const nextVer = String(uploadedRes.revision?.version || file.revision.version);
              let uploadedCanvasMeta = {};
              if (extOf(localPath) === "base" || extOf(localPath) === "canvas") {
                try {
                  const uploadedText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(uploadBytes);
                  if (extOf(localPath) === "base") cacheBaseText(file.id, localPath, uploadedText);
                  else {
                    cacheCanvasText(file.id, localPath, uploadedText);
                    uploadedCanvasMeta = await canvasMetaPatch(localPath, uploadedText);
                  }
                } catch {}
              }
              remember(localPath, {
                userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
                version: nextVer, sha256: uploadSha, remoteSha256: uploadSha,
                kind: file.kind, canEdit: true, sourcePath: file.path, propsVersion: 3, ...uploadedCanvasMeta, ...statMeta(ensured.fileObj),
              });
              counts.uploaded++;
              failedUpdates.delete(localPath);
              emit("uploaded", file, localPath);
              continue;
            } catch (uploadErr) {
              if (uploadErr?.code === "WRITE_RESULT_UNKNOWN") {
                await new Promise(resolve => setTimeout(resolve, 1200));
                try {
                  const checkRemote = await downloadRemoteBytes(file);
                  if (checkRemote?.sha256 === uploadSha) {
                    let recCanvasMeta = {};
                    if (extOf(localPath) === "base" || extOf(localPath) === "canvas") {
                      try {
                        const uploadedText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(uploadBytes);
                        if (extOf(localPath) === "base") cacheBaseText(file.id, localPath, uploadedText);
                        else {
                          cacheCanvasText(file.id, localPath, uploadedText);
                          recCanvasMeta = await canvasMetaPatch(localPath, uploadedText);
                        }
                      } catch {}
                    }
                    remember(localPath, {
                      userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
                      version: checkRemote.revision.version, sha256: uploadSha, remoteSha256: uploadSha,
                      kind: file.kind, canEdit: true, sourcePath: file.path, propsVersion: 3, ...recCanvasMeta, ...statMeta(ensured.fileObj),
                    });
                    counts.uploaded++;
                    failedUpdates.delete(localPath);
                    emit("uploaded", file, localPath, { reason: "reconciled" });
                    continue;
                  }
                } catch {}
              }
              if (uploadErr?.code !== "REVISION_CONFLICT") {
                const isContentLimit = uploadErr?.code === "CONTENT_LIMIT" || uploadErr?.httpStatus === 413;
                failedUpdates.set(localPath, {
                  mtime: existing.stat?.mtime ?? 0,
                  size: existing.stat?.size ?? -1,
                  remoteVer: String(file.revision?.version || ""),
                  reason: isContentLimit ? "CONTENT_LIMIT" : (uploadErr?.code || "update_failed"),
                  retryAfter: Date.now() + (isContentLimit ? 3_600_000 : 900_000),
                });
                throw uploadErr;
              }
              if (isEditorDirty(existing)) {
                counts.deferred++;
                emit("deferred", file, localPath, { reason: "open_editor" });
                continue;
              }
              // Race lost -> fall through to structural Canvas/.base merge or Drive wins resolution below!
            }
          }

          // Conflict (both Drive & local modified): NEVER clobber an actively edited file!
          if (isEditorDirty(existing)) {
            counts.deferred++;
            emit("deferred", file, localPath, { reason: "open_editor" });
            continue;
          }
          if (docsYamlConflictPending(known, file)) {
            counts.conflicts++;
            emit("conflict", file, localPath, { reason: "docs_yaml_pending" });
            continue;
          }
          const remote = await downloadRemoteBytes(file);
          if (isEditorDirty(existing)) {
            counts.deferred++;
            emit("deferred", file, localPath, { reason: "open_editor" });
            continue;
          }
          const remoteConflictNorm = isTextKind(file.kind)
            ? (() => { try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(remote.data).replace(/\r\n?/g, "\n"); } catch { return null; } })()
            : null;
          let conflictMatchesRemote = localHash === remote.sha256 ||
            (localNormText !== null && remoteConflictNorm !== null && localNormText === remoteConflictNorm);
          if (!conflictMatchesRemote && isMdPath(localPath) && remoteConflictNorm !== null && localNormText !== null) {
            const remoteInjectedNorm = applyMdProps(localPath, remoteConflictNorm, file.id, { fallbackText: localNormText }).text.replace(/\r\n?/g, "\n");
            if (localNormText === remoteInjectedNorm) conflictMatchesRemote = true;
          }
          if (!conflictMatchesRemote && extOf(localPath) === "canvas" && remoteConflictNorm !== null && localNormText !== null) {
            if (canvasContentEquals(localNormText, remoteConflictNorm, { stripMediaUrl: true, ignoreOrder: true })) conflictMatchesRemote = true;
          }
          if (conflictMatchesRemote) {
            const ensured = await ensureExistingMdProps(existing, localPath, localBytes, localHash, file.id);
            let sameCanvasMeta = {};
            if (extOf(localPath) === "base") {
              try { cacheBaseText(file.id, localPath, new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(remote.data)); } catch {}
            } else if (extOf(localPath) === "canvas" && remoteConflictNorm !== null) {
              cacheCanvasText(file.id, localPath, remoteConflictNorm);
              sameCanvasMeta = await canvasMetaPatch(localPath, remoteConflictNorm);
            }
            remember(localPath, {
              userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
              version: remote.revision.version, sha256: ensured.sha256, remoteSha256: remote.sha256, kind: file.kind,
              canEdit: Boolean(listing.canEdit), sourcePath: file.path,
              ...(ensured.deferred ? {} : { propsVersion: 3 }), ...sameCanvasMeta, ...statMeta(ensured.fileObj),
            });
            counts.unchanged++;
            emit("unchanged", file, localPath);
            continue;
          }
          // For Obsidian .base conflicts, merge YAML views structurally so filter/layout edits survive concurrent updates!
          if (extOf(localPath) === "base" && pushLocal && listing.canEdit) {
            try {
              const localText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(localBytes);
              const remoteText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(remote.data);
              const mergedBase = mergeBaseYamlText(baseTextCache.get(file.id) ?? null, localText, remoteText, { preferLocal: true });
              if (mergedBase && mergedBase !== remoteText) {
                const mergedBytes = encoder.encode(mergedBase);
                const mergedSha = await hashBytes(mergedBytes);
                const mergedRes = await syncCall(identity, {}, {
                  action: "update", fileId: file.id, bindingRevision: listing.bindingRevision,
                  requestId: safeRandomUuid(), format: "text",
                  expectedVersion: String(remote.revision.version), expectedSha256: remote.sha256,
                  content: mergedBase,
                });
                const fileObj = await writeLocalBytes(localPath, mergedBytes.buffer.slice(mergedBytes.byteOffset, mergedBytes.byteOffset + mergedBytes.byteLength), true);
                cacheBaseText(file.id, localPath, mergedBase);
                remember(localPath, {
                  userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
                  version: String(mergedRes.revision?.version || remote.revision.version), sha256: mergedSha, remoteSha256: mergedSha,
                  kind: file.kind, canEdit: true, sourcePath: file.path, propsVersion: 3, ...statMeta(fileObj),
                });
                counts.uploaded++;
                emit("uploaded", file, localPath, { reason: "base_merged" });
                continue;
              }
            } catch {
              // Fall back safely to Drive-wins + archive backup below.
            }
          }
          // For Obsidian .canvas conflicts, structurally merge cards/edges under INV-3 Monotonicity Guard:
          // NEVER silently shrink local .canvas nodes (`canvas_remote_adopted` forbidden when node count drops without verified committed base).
          if (extOf(localPath) === "canvas" && localNormText !== null && remoteConflictNorm !== null) {
            try {
              const cachedCanvasBase = canvasBaseCache.get(file.id) ?? null;
              const cleanLocal = readCanvas(localNormText) ? localNormText : (sanitizeCanvasJson(localNormText)?.text ?? localNormText);
              const allowShrinkOnConflict = await canSafelyShrinkCanvas(file.id, cleanLocal, known, isEditorDirty(existing) || liveProtected);
              let mergedCanvas = listing.canEdit
                ? mergeCanvasBestEffort(cachedCanvasBase, cleanLocal, remoteConflictNorm, { prefer: "local" })
                : null;
              const monoBest = mergedCanvas ? checkCanvasMonotonicity(cleanLocal, mergedCanvas) : { shrunk: true, parseError: true };
              if ((monoBest.shrunk || monoBest.parseError) && !allowShrinkOnConflict) {
                // M4a FIX: Poisoned/stale canvasBaseCache tried to drop local nodes — switch to strictly additive union merge!
                mergedCanvas = mergeCanvasUnion(cleanLocal, remoteConflictNorm);
              }
              if (mergedCanvas && canvasContentEquals(mergedCanvas, remoteConflictNorm, { stripMediaUrl: false, ignoreOrder: true })) {
                const monoRemote = checkCanvasMonotonicity(cleanLocal, remoteConflictNorm);
                if ((monoRemote.shrunk || monoRemote.parseError) && !allowShrinkOnConflict) {
                  mergedCanvas = mergeCanvasUnion(cleanLocal, remoteConflictNorm);
                } else {
                  const remoteBytesToWrite = encoder.encode(remoteConflictNorm);
                  const fileObj = await writeLocalBytes(localPath, remoteBytesToWrite.buffer.slice(remoteBytesToWrite.byteOffset, remoteBytesToWrite.byteOffset + remoteBytesToWrite.byteLength), true, { fileId: file.id, version: String(remote.revision.version), prevDiskSha: localHash, allowShrink: allowShrinkOnConflict, reason: "canvas_remote_adopted" });
                  cacheCanvasText(file.id, localPath, remoteConflictNorm);
                  const cMeta = await canvasMetaPatch(localPath, remoteConflictNorm);
                  remember(localPath, {
                    userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
                    version: String(remote.revision.version), sha256: await hashBytes(remoteBytesToWrite), remoteSha256: remote.sha256,
                    kind: file.kind, canEdit: true, sourcePath: file.path, propsVersion: 3, ...cMeta, ...statMeta(fileObj),
                  });
                  counts.downloaded++; counts.saved++;
                  emit("saved", file, localPath, { reason: "canvas_remote_adopted" });
                  continue;
                }
              }
              if (mergedCanvas && !canvasTextEquals(mergedCanvas, remoteConflictNorm)) {
                const mergedBytes = encoder.encode(mergedCanvas);
                const mergedSha = await hashBytes(mergedBytes);
                if (pushLocal && listing.canEdit) {
                  const mergedRes = await syncCall(identity, {}, {
                    action: "update", fileId: file.id, bindingRevision: listing.bindingRevision,
                    requestId: safeRandomUuid(), format: "canvas",
                    expectedVersion: String(remote.revision.version), expectedSha256: remote.sha256,
                    content: mergedCanvas,
                  });
                  const fileObj = await writeLocalBytes(localPath, mergedBytes.buffer.slice(mergedBytes.byteOffset, mergedBytes.byteOffset + mergedBytes.byteLength), true, { fileId: file.id, version: String(mergedRes.revision?.version || remote.revision.version), prevDiskSha: localHash, allowShrink: allowShrinkOnConflict, reason: "canvas_merged" });
                  cacheCanvasText(file.id, localPath, mergedCanvas);
                  const cMeta = await canvasMetaPatch(localPath, mergedCanvas);
                  remember(localPath, {
                    userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
                    version: String(mergedRes.revision?.version || remote.revision.version), sha256: mergedSha, remoteSha256: mergedSha,
                    kind: file.kind, canEdit: true, sourcePath: file.path, propsVersion: 3, ...cMeta, ...statMeta(fileObj),
                  });
                  counts.uploaded++;
                  emit("uploaded", file, localPath, { reason: "canvas_merged" });
                  continue;
                }
                const { conflictPath: remoteBackup } = await safeIo.writeVisibleConflictCopy(localPath, remoteConflictNorm, { tag: "conflict-remote" });
                if (isEditorDirty(existing)) {
                  counts.deferred++;
                  emit("deferred", file, localPath, { reason: "open_editor" });
                  continue;
                }
                await writeLocalBytes(localPath, mergedBytes.buffer.slice(mergedBytes.byteOffset, mergedBytes.byteOffset + mergedBytes.byteLength), true, { fileId: file.id, version: String(remote.revision.version), prevDiskSha: localHash, allowShrink: allowShrinkOnConflict, reason: "merged_canvas" });
                cacheCanvasText(file.id, localPath, remoteConflictNorm);
                const remoteCanvasMeta = await canvasMetaPatch(localPath, remoteConflictNorm);
                remember(localPath, {
                  userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
                  version: String(remote.revision.version), sha256: remote.sha256, remoteSha256: remote.sha256,
                  kind: file.kind, canEdit: Boolean(listing.canEdit), sourcePath: file.path, propsVersion: 3, ...remoteCanvasMeta,
                });
                counts.archivedConflicts++;
                counts.backups.push({ path: localPath, backupPath: remoteBackup, reason: "merged_canvas" });
                emit("archived_conflict", file, localPath, { backupPath: remoteBackup, conflictPath: remoteBackup, reason: "merged_canvas" });
                continue;
              }
            } catch {
              // Fall through to non-destructive visible conflict copy below (NEVER wipe local .canvas!).
            }
            // M4c FIX: Never overwrite local .canvas via drive_wins_conflict — keep local intact + visible sibling conflict file!
            const { conflictPath } = await safeIo.writeVisibleConflictCopy(localPath, remoteConflictNorm, { tag: "conflict-remote" });
            counts.archivedConflicts++;
            counts.conflicts++;
            counts.backups.push({ path: localPath, backupPath: conflictPath, reason: "canvas_conflict_copy" });
            emit("archived_conflict", file, localPath, { backupPath: conflictPath, conflictPath, reason: "canvas_conflict_copy" });
            continue;
          }
          if (await archiveIfUnrepairableDocsMd(remote, file, localPath, localNormText, known)) {
            continue;
          }
          // Wave 63 P0: a Markdown note edited here and on Drive is merged, never replaced by the Drive copy.
          // The merged note stays on disk; the base is set to the downloaded Drive revision without stat
          // metadata, so the next cycle sees a plain local edit and uploads it through the normal push path.
          const mergedMd = isMdPath(localPath) && isTextKind(file.kind) && pushLocal && listing.canEdit
            && localNormText !== null && remoteConflictNorm !== null
            ? mergeMarkdownUnion(localNormText, remoteConflictNorm)
            : null;
          if (typeof mergedMd === "string") {
            const remoteBackup = await writeArchiveBackup(file.path, remote.data, "conflicts");
            if (isEditorDirty(existing)) {
              counts.deferred++;
              emit("deferred", file, localPath, { reason: "open_editor" });
              continue;
            }
            await writeSyncedFile(localPath, new TextEncoder().encode(mergedMd).buffer, true, file.id, { fallbackText: localNormText });
            remember(localPath, {
              userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
              version: remote.revision.version, sha256: remote.sha256, remoteSha256: remote.sha256, kind: file.kind,
              canEdit: Boolean(listing.canEdit), sourcePath: file.path, propsVersion: 3,
            });
            counts.archivedConflicts++;
            counts.backups.push({ path: localPath, backupPath: remoteBackup, reason: "merged_markdown" });
            emit("archived_conflict", file, localPath, { backupPath: remoteBackup, reason: "merged_markdown" });
            continue;
          }
          const backup = await writeArchiveBackup(file.path, localBytes, "conflicts");
          const synced = await writeSyncedFile(localPath, remote.data, isTextKind(file.kind), file.id, { fallbackText: localNormText });
          const healed = await tryAutoHealRemoteMd(remote, file, localPath, synced.writtenSha256, synced.healedText);
          remember(localPath, {
            userId: identity.userId, fileId: file.id, bindingRevision: listing.bindingRevision,
            version: healed.version, sha256: synced.writtenSha256, remoteSha256: healed.remoteSha256, kind: file.kind,
            canEdit: Boolean(listing.canEdit), sourcePath: file.path, propsVersion: 3, ...statMeta(synced.fileObj),
          });
          counts.archivedConflicts++;
          counts.backups.push({ path: localPath, backupPath: backup, reason: "drive_wins_conflict" });
          emit("archived_conflict", file, localPath, { backupPath: backup, reason: "drive_wins_conflict" });
          activeTransport.clearFailure(leaseKey);
        } catch (error) {
          if (error?.code === "AUTH_REQUIRED" || error?.code === "ROOT_BINDING_CHANGED") fatal = error;
          else if (error?.code === "SYNC_CANCELLED") break;
          else {
            const isContentLimit = error?.code === "CONTENT_LIMIT" || error?.httpStatus === 413;
            activeTransport.recordFailure(leaseKey, error, isContentLimit ? { cooldownMs: 3_600_000 } : {});
            counts.skipped++;
            emit("skipped", file, localPath, {
              reason: isContentLimit ? "CONTENT_LIMIT" : (error?.code || "unavailable"),
              ...(isContentLimit ? { message: error?.message } : {}),
            });
          }
        } finally {
          if (leaseAcquired) leases.release(leaseKey, "bg-sync");
          driveProgress.settle(localPath, "done");
        }
      }
    }));
    driveProgress.flush();
    if (fatal) throw fatal;
    if (isCancelled()) throw syncError("SYNC_CANCELLED");

    // 3B) Trash source folders left empty after Step 1B/1C child-file merges or Step 3 individual deletes.
    if (pushLocal && listing.canEdit && structureMode === "push" && !bindingTransition && Array.isArray(_extraEmptyFolderDeletes) && _extraEmptyFolderDeletes.length > 0) {
      const sortedExtraEmpty = [..._extraEmptyFolderDeletes].sort(
        (a, b) => (b.relOld || "").split("/").length - (a.relOld || "").split("/").length,
      );
      for (const op of sortedExtraEmpty) {
        if (isCancelled() || !op?.folderId) break;
        try {
          const trashedRes = await syncCall(identity, {}, {
            action: "trash_folder",
            fileId: op.folderId,
            bindingRevision: listing.bindingRevision,
            requestId: safeRandomUuid(),
            onlyIfEmpty: true,
          });
          if (trashedRes.trashed) {
            counts.foldersTrashedRemote++;
            counts.trashedRemote++;
            forgetFolder(op.path);
            emit("trashed_folder_remote", { id: op.folderId, path: op.relOld, kind: "folder" }, op.path);
            if (op.rawOp) removeFolderOp(op.rawOp);
          }
        } catch (err) {
          if (err?.code === "TRASHED" || err?.code === "NOT_FOUND" || err?.code === "FILE_NOT_FOUND") {
            counts.foldersTrashedRemote++;
            counts.trashedRemote++;
            forgetFolder(op.path);
            if (op.rawOp) removeFolderOp(op.rawOp);
          }
        }
      }
    }

    // 4) Drive deletions: when tree listing is complete, archive & remove tracked files deleted in Drive.
    // On a real checkpoint switch (bindingTransition), also archive truly removed old-checkpoint files under
    // migrated-checkpoint even in bootstrap adopt mode — while NEVER touching any path present in the new manifest!
    const runStep4 = !listing.partial && (!bootstrapVault || (bindingTransition && vaultState !== "COPIED_VAULT" && vaultState !== "IDB_EVICTED"));
    if (runStep4) {
      const removedInStep4Dirs = [...revertedFromDirs];
      const step4Candidates = [];
      for (const [trackedPath, row] of [...effectiveEntries]) {
        if (isCancelled()) break;
        if (row?.userId !== identity.userId || row?.kind === "platform") continue;
        // Scope strictly to current sync prefix & never touch legacy FlightClub/ subtree in Step 4.
        if (isReservedSystemPath(trackedPath) || stripPrefix(trackedPath) === null || isLegacyFlightClubSubtree(trackedPath, prefix, rawRemoteFiles)) continue;
        if (remoteById.has(row.fileId) || allSeenRemoteIds.has(row.fileId)) continue;
        // P0-1 defense-in-depth: NEVER delete a path that exists in the active remote manifest
        // OR was just adopted/rebound in Step 3 under a new fileId!
        if (remoteByLocalKey.has(nfcKey(trackedPath))) continue;
        const currentTracked = lookupNfc(trackedPath);
        if (currentTracked?.fileId && currentTracked.fileId !== row.fileId) continue;
        const trackedRel = stripPrefix(trackedPath);
        if (trackedRel && OTHER_ROOT.test(trackedRel)) {
          const aliasLocalPath = joinPrefix(localOtherPath(trackedRel, { preferCanonicalOnConflict: true }));
          if (remoteByLocalKey.has(nfcKey(aliasLocalPath))) continue;
        }
        const existing = vault.getAbstractFileByPath(trackedPath);
        if (existing instanceof TFile && isEditorDirty(existing)) {
          counts.deferred++;
          emit("deferred", null, trackedPath, { reason: "open_editor" });
          continue;
        }
        const existingNfc = findLocalEntry(trackedPath);
        if (existingNfc instanceof TFile && isEditorDirty(existingNfc)) {
          counts.deferred++;
          emit("deferred", null, trackedPath, { reason: "open_editor" });
          continue;
        }
        step4Candidates.push({ trackedPath, row, existing: existingNfc || existing, originalPath: (existingNfc || existing)?.path });
      }
      if (step4Candidates.length > 0 && !bindingTransition) {
        await probeBatchGoneOnDrive(step4Candidates.map(item => item.row.fileId));
      }
      if (step4Candidates.length > 1 && !bindingTransition) {
        let probeIdx = 0;
        let probeFatal = null;
        await Promise.all(Array.from({ length: Math.min(6, step4Candidates.length) }, async () => {
          while (!probeFatal && probeIdx < step4Candidates.length && !isCancelled()) {
            const item = step4Candidates[probeIdx++];
            try {
              await confirmGoneOnDrive(item.row.fileId, item.row.bindingRevision);
            } catch (err) {
              probeFatal = err;
            }
          }
        }));
        if (probeFatal) throw probeFatal;
      }
      for (const { trackedPath, row, existing, originalPath } of step4Candidates) {
        if (isCancelled()) break;
        if (!(await confirmGoneOnDrive(row.fileId, row.bindingRevision))) {
          counts.deferred++;
          emit("deferred", null, trackedPath, { reason: "unlisted_on_drive", fileId: row.fileId });
          continue;
        }
        if (existing instanceof TFile) {
          if (!canArchiveLocal(existing, originalPath, row.fileId, true)) {
            pendingLocalDelete.add(existing);
            counts.deferred++;
            emit("deferred", null, trackedPath, { reason: "open_editor", fileId: row.fileId });
            continue;
          }
          const localBytes = await vault.readBinary(existing);
          const localHash = await hashBytes(localBytes);
          const localClean = Boolean(!bindingTransition && row?.sha256 && (localHash === row.sha256 || (row.remoteSha256 && localHash === row.remoteSha256)));
          // Retain unpushed edits and their binding. Step 5 must not recreate
          // the deleted document on Drive or overwrite it on the next pass.
          if (!localClean && !bindingTransition && !allowSafetyOverride) {
            pendingLocalDelete.add(existing);
            counts.conflicts++;
            emit("conflict", null, trackedPath, { reason: "remote_delete_local_edits", fileId: row.fileId });
            continue;
          }
          const backup = await archiveAndRemove(existing, originalPath, row.fileId, true, row.sourcePath || trackedPath,
            localBytes, localHash, bindingTransition ? "migrated-checkpoint" : "deleted-on-drive");
          if (!backup) continue;
          counts.archivedRemoteDelete++;
          if (bindingTransition) counts.migratedArchive++;
          else if (localClean) counts.cleanRemoteDelete++;
          counts.backups.push({ path: trackedPath, backupPath: backup, reason: bindingTransition ? "root_migrated" : localClean ? "deleted_on_drive_clean" : "deleted_on_drive" });
          emit("archived_delete", null, trackedPath, {
            backupPath: backup,
            ...(bindingTransition ? { bindingTransition: true } : {}),
            ...(localClean ? { cleanRemoteDelete: true } : {}),
          });
        }
        const parentDir = trackedPath.includes("/") ? trackedPath.slice(0, trackedPath.lastIndexOf("/")) : "";
        if (parentDir) removedInStep4Dirs.push(parentDir);
        forget(trackedPath);
      }

      // 4b) Prune strictly empty legacy folders after Drive deletions / root transitions.
      const remoteFolderPaths = new Set();
      const addRemoteFolderAncestors = localFolder => {
        let cur = localFolder;
        while (cur && (!prefix || cur === prefix || cur.startsWith(prefix + "/"))) {
          remoteFolderPaths.add(cur.normalize("NFC").toLowerCase());
          const slash = cur.lastIndexOf("/");
          cur = slash > 0 ? cur.slice(0, slash) : "";
        }
      };
      for (const folder of remoteFolders) addRemoteFolderAncestors(joinPrefix(folder.path));
      for (const file of files) {
        const full = joinPrefix(file.path);
        const slash = full.lastIndexOf("/");
        if (slash > 0) addRemoteFolderAncestors(full.slice(0, slash));
      }

      const activePendingFolderPaths = new Set();
      const addPendingAncestors = localPath => {
        let cur = localPath;
        while (cur) {
          activePendingFolderPaths.add(cur.normalize("NFC").toLowerCase());
          const slash = cur.lastIndexOf("/");
          cur = slash > 0 ? cur.slice(0, slash) : "";
        }
      };
      for (const op of pendingFolderList) {
        if (consumedFolderOps.has(op)) continue;
        if (op?.path) addPendingAncestors(op.path);
        if (op?.newPath) addPendingAncestors(op.newPath);
        if (op?.oldPath) addPendingAncestors(op.oldPath);
      }
      for (const p of deferredStructureLocalPaths) {
        const slash = p.lastIndexOf("/");
        if (slash > 0) addPendingAncestors(p.slice(0, slash));
      }

      const pruneCandidates = new Set();
      const addPruneAncestors = folderPath => {
        let cur = folderPath;
        while (cur && cur !== prefix && (!prefix || cur.startsWith(prefix + "/")) && !isReservedSystemPath(cur)) {
          pruneCandidates.add(cur);
          const slash = cur.lastIndexOf("/");
          cur = slash > 0 ? cur.slice(0, slash) : "";
        }
      };
      for (const dir of removedInStep4Dirs) addPruneAncestors(dir);
      for (const [folderPath, meta] of [...folderMap.entries()]) {
        if (meta?.userId !== identity.userId) continue;
        if (remoteFolderById.has(meta.folderId)) continue;
        const normKey = folderPath.normalize("NFC").toLowerCase();
        if (remoteFolderPaths.has(normKey) || activePendingFolderPaths.has(normKey)) continue;
        forgetFolder(folderPath);
        folderMap.delete(folderPath);
        addPruneAncestors(folderPath);
      }

      const sortedPrune = [...pruneCandidates].sort((a, b) => b.split("/").length - a.split("/").length || b.localeCompare(a));
      const removedPaths = new Set();
      for (const folderPath of sortedPrune) {
        if (isCancelled()) break;
        if (!folderPath || folderPath === prefix || isReservedSystemPath(folderPath)) continue;
        if (prefix && !folderPath.startsWith(prefix + "/")) continue;
        const normKey = folderPath.normalize("NFC").toLowerCase();
        if (remoteFolderPaths.has(normKey) || activePendingFolderPaths.has(normKey)) continue;
        const folderObj = vault.getAbstractFileByPath(folderPath);
        if (!(folderObj instanceof TFolder)) continue;
        if (Array.isArray(folderObj.children) && folderObj.children.some(c => c && !removedPaths.has(c.path))) continue;
        const childPrefix = folderPath + "/";
        const hasLoadedChild = vault.getAllLoadedFiles().some(entry =>
          entry?.path && !removedPaths.has(entry.path) && entry.path.startsWith(childPrefix),
        );
        if (hasLoadedChild) continue;
        markInternalPath(folderPath);
        if (typeof vault.trash !== "function" && typeof vault.delete !== "function") continue;
        await safeIo.safeVaultDelete(folderObj, { reason: "prune_empty_folder" });
        markInternalPath(folderPath);
        removedPaths.add(folderPath);
        disk.delete(normKey);
        counts.prunedEmptyFolders++;
      }
    }

    // 5) New local files inside localVaultRoot -> upload to Google Drive (bounded concurrency + progress).
    if (pushLocal && listing.canEdit && !bindingTransition) {
      const FORBIDDEN_DRIVE_DIR_RE = /^(?:(?:(?:інше|інша|other)\/)?(?:00\s+)?(?:FlightClub Platform|FlightClub Shared|FlightClub Sync Archive)|Майно|Люди|Події|Приховані)(?:\/|$)/iu;
      const isPlatformNoteText = text => {
        if (typeof text !== "string") return false;
        if (/<!--\s*fc:(?:generated|read-only)\s*-->/i.test(text)) return true;
        const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
        return Boolean(fmMatch && (/^\s*fc-schema\s*:\s*\d+/m.test(fmMatch[1]) || (/^\s*fc-kind\s*:/m.test(fmMatch[1]) && /^\s*fc-id\s*:/m.test(fmMatch[1]))));
      };
      const toCreate = [];
      for (const file of vault.getAllLoadedFiles()) {
        if (!(file instanceof TFile)) continue;
        if (pendingLocalDelete.has(file)) continue;
        if (isReservedSystemPath(file.path) || IGNORED_LOCAL_FILE.test(file.path)) continue;
        if (deferredStructureLocalPaths.has(file.path)) continue;
        const rel = stripPrefix(file.path);
        if (!rel || !validPath(nfc(rel)) || EXCLUDED.test(file.path) || /\.zip$/i.test(file.path) || /(?:^|\/)FlightClub Canvas — .*\.canvas$/i.test(file.path)) continue;
        if (isLegacyPlatformFilename(file.path) || FORBIDDEN_DRIVE_DIR_RE.test(rel)) {
          counts.skipped++;
          emit("skipped", null, file.path, { reason: "platform_protected" });
          continue;
        }
        // Guard against re-uploading leftover FlightClub/ legacy subfolder (or nested FlightClub/FlightClub/) back to Drive!
        if (isLegacyFlightClubSubtree(file.path, prefix, rawRemoteFiles)) {
          counts.skipped++;
          emit("skipped", null, file.path, { reason: "legacy_flightclub_guarded" });
          continue;
        }
        // INV-5 (M7): Never upload brand-new files into a duplicate/ambiguous remote folder!
        if (isUnderAmbiguousRemoteFolder(rel)) {
          counts.deferred++;
          emit("deferred", null, file.path, { reason: "ambiguous_remote_folder" });
          continue;
        }
        if (activeTransport.isQuarantined(file.path)) {
          counts.skipped++;
          emit("skipped", null, file.path, { reason: "quarantined" });
          continue;
        }
        if (remoteByLocalKey.has(file.path.normalize("NFC").toLowerCase())) continue;
        const trackedRow = lookupNfc(file.path);
        if (trackedRow?.fileId && remoteById.has(trackedRow.fileId)) continue;
        // v1.17.6 (#16, root cause C): a file this account already tracks is a known Drive file, never a new one.
        // When it is missing from the listing (trashed elsewhere, partial listing, ACL lag) it must not be uploaded
        // again as a fresh copy: that resurrected files other people had just deleted.
        if (trackedRow?.fileId && trackedRow.userId === identity.userId && trackedRow.kind !== "platform") {
          counts.deferred++;
          emit("deferred", null, file.path, { reason: "unlisted_on_drive", fileId: trackedRow.fileId });
          continue;
        }
        if (isActivelyTyping(file)) {
          counts.deferred++;
          emit("deferred", null, file.path, { reason: "open_editor" });
          continue;
        }
        const statMtime = file.stat?.mtime ?? 0;
        const statSize = file.stat?.size ?? -1;
        const prevFail = failedCreates.get(file.path);
        if (prevFail && prevFail.mtime === statMtime && prevFail.size === statSize && Date.now() < prevFail.retryAfter) {
          counts.skipped++;
          emit("skipped", null, file.path, { reason: prevFail.reason || "create_cooldown" });
          continue;
        }
        const format = formatForExtension(file.path);
        if (format) toCreate.push({ file, originalPath: file.path, rel, format, statMtime, statSize });
      }
      if (toCreate.length) {
        // Defense-in-depth against RC-2 duplicate folder race: when 2+ parallel uploads target the same
        // brand-new folder, pre-create shared missing parent folders sequentially before the 4-worker pool.
        if (toCreate.length > 1) {
          const knownRemoteDirs = new Set(remoteFolderByRelKey.keys());
          for (const rf of remoteFiles) {
            const rfParts = String(rf?.path || "").split("/").slice(0, -1);
            for (let depth = 1; depth <= rfParts.length; depth++) {
              knownRemoteDirs.add(rfParts.slice(0, depth).join("/").normalize("NFC").toLowerCase());
            }
          }
          const dirUseCount = new Map();
          const dirRelByKey = new Map();
          for (const item of toCreate) {
            const parts = item.rel.split("/").slice(0, -1);
            for (let depth = 1; depth <= parts.length; depth++) {
              const relDir = parts.slice(0, depth).join("/");
              const dirKey = relDir.normalize("NFC").toLowerCase();
              if (!knownRemoteDirs.has(dirKey)) {
                dirUseCount.set(dirKey, (dirUseCount.get(dirKey) || 0) + 1);
                if (!dirRelByKey.has(dirKey)) dirRelByKey.set(dirKey, relDir);
              }
            }
          }
          const orderedSharedMissingDirs = [...dirRelByKey.entries()]
            .filter(([dirKey]) => (dirUseCount.get(dirKey) || 0) >= 2)
            .map(([, relDir]) => relDir)
            .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
          for (const relDir of orderedSharedMissingDirs) {
            if (isCancelled()) break;
            try {
              const createdDirRes = await syncCall(identity, {}, {
                action: "create_folder",
                path: relDir,
                bindingRevision: listing.bindingRevision,
                requestId: safeRandomUuid(),
              });
              const fid = createdDirRes.fileId || createdDirRes.file?.id;
              if (fid) {
                const folderMeta = { id: fid, path: relDir, kind: "folder" };
                remoteFolderById.set(fid, folderMeta);
                remoteFolderByRelKey.set(relDir.normalize("NFC").toLowerCase(), folderMeta);
                rememberFolder(joinPrefix(relDir), {
                  userId: identity.userId,
                  folderId: fid,
                  sourcePath: relDir,
                  bindingRevision: listing.bindingRevision,
                  version: String(createdDirRes.revision?.version || "1"),
                });
              }
            } catch {
              // Fall through; server ensureFolderChain mutex still guarantees single folder creation.
            }
          }
        }
        let createNext = 0;
        const remoteByMd5 = new Map();
        for (const rf of remoteFiles) {
          const rMd5 = typeof rf?.revision?.md5Checksum === "string" ? rf.revision.md5Checksum.toLowerCase() : "";
          if (rMd5 && !remoteByMd5.has(rMd5)) remoteByMd5.set(rMd5, rf);
        }
        const uploadProgress = createProgressTracker({
          total: toCreate.length,
          phase: "upload",
          throttleMs: 0,
          onProgress: (st) => {
            report(st.completed, st.total, st.phase, st.activePath);
            if (typeof onProgress === "function") {
              try { onProgress(st); } catch {}
            }
          },
        });
        uploadProgress.step(toCreate[0]?.file?.path || null, "uploading");
        await Promise.all(Array.from({ length: Math.min(4, toCreate.length) }, async () => {
          while (!fatal && createNext < toCreate.length && !isCancelled()) {
            const { file, originalPath, rel, format, statMtime, statSize } = toCreate[createNext++];
            uploadProgress.step(file.path, "uploading");
            if (isActiveLiveFile(file.path) || leases.isLiveProtected(file.path)) { uploadProgress.settle(file.path, "deferred"); continue; }
            try {
              runCancel.throwIfCancelled();
              const localBytes = await vault.readBinary(file);
              if (format === "binary" ? localBytes.byteLength > 8_388_608 : localBytes.byteLength > 1_048_576) {
                counts.skipped++;
                failedCreates.set(file.path, { mtime: statMtime, size: statSize, reason: "oversized", retryAfter: Date.now() + 900_000 });
                emit("skipped", null, file.path, { reason: "oversized" });
                continue;
              }
              let decodedText = null;
              let uploadBytes = localBytes;
              if (format !== "binary") {
                decodedText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(localBytes);
                if (format === "canvas") {
                  const origCanvasText = decodedText;
                  const prepared = prepareCanvasForCreate(decodedText);
                  if (prepared.emptyTransient || prepared.defer) {
                    counts.deferred++;
                    emit("deferred", null, file.path, { reason: "empty_canvas_transient" });
                    continue;
                  }
                  if (prepared.changed) {
                    decodedText = prepared.text;
                    uploadBytes = encoder.encode(decodedText);
                    try {
                      markInternalPath(file.path);
                      await safeIo.safeVaultWrite(file, decodedText, {
                        op: "canvas_sanitize",
                        reason: "prepare_canvas_create",
                        textFile: true,
                        allowShrink: false,
                        processFn: (cur) => (cur === origCanvasText ? decodedText : cur),
                      });
                    } catch {}
                  }
                }
                if (format === "text" && isMdPath(file.path) && isPlatformNoteText(decodedText)) {
                  counts.skipped++;
                  failedCreates.set(file.path, { mtime: statMtime, size: statSize, reason: "platform_protected", retryAfter: Date.now() + 900_000 });
                  emit("skipped", null, file.path, { reason: "platform_protected" });
                  continue;
                }
                // Anti-duplicate & anti-resurrection guard (RC-4D): NEVER re-upload a local .md copy whose YAML
                // drive_url/site_url references a known Drive file (still present OR deleted by a teammate).
                if (format === "text" && isMdPath(file.path)) {
                  const embeddedId = extractEmbeddedDriveIdFromText(decodedText);
                  if (embeddedId && allSeenRemoteIds.has(embeddedId)) {
                    const existingRemote = remoteById.get(embeddedId) || null;
                    const canonicalPath = existingRemote ? joinPrefix(existingRemote.path) : null;
                    counts.conflicts++;
                    counts.duplicateLocalCopies++;
                    if (canonicalPath && canonicalPath !== file.path) {
                      counts.duplicateCopies.push({
                        fileId: embeddedId,
                        duplicatePath: file.path,
                        canonicalPath,
                      });
                    }
                    emit("conflict", existingRemote, file.path, {
                      reason: "duplicate_local_copy",
                      duplicateFileId: embeddedId,
                      duplicateOfPath: canonicalPath,
                    });
                    continue;
                  }
                  if (embeddedId && !allSeenRemoteIds.has(embeddedId)) {
                    if (listing.partial) {
                      counts.deferred++;
                      emit("deferred", null, file.path, { reason: "unlisted_on_drive", fileId: embeddedId });
                      continue;
                    }
                    const gone = await confirmGoneOnDrive(embeddedId);
                    // An unbound note can contain a copied YAML link. A 404
                    // alone does not establish that the note itself was trashed.
                    if (gone && remoteStatusById.get(embeddedId) === "trashed") {
                      const backup = await archiveAndRemove(file, originalPath, embeddedId, false, rel,
                        localBytes, await hashBytes(localBytes), "deleted-on-drive");
                      if (!backup) continue;
                      forget(originalPath);
                      counts.archivedRemoteDelete++;
                      counts.backups.push({ path: file.path, backupPath: backup, reason: "deleted_on_drive" });
                      emit("archived_delete", null, file.path, { backupPath: backup, fileId: embeddedId });
                      continue;
                    }
                    counts.deferred++;
                    emit("deferred", null, file.path, { reason: "unlisted_on_drive", fileId: embeddedId });
                    continue;
                  }
                }
              }
              // Non-.md MD5 dedupe (`.canvas`, `.base`, media): prevent uploading byte-identical copies that already exist on Drive!
              if (!isMdPath(file.path) && localBytes.byteLength > 0 && remoteByMd5.size > 0) {
                const isTrivialEmptyCanvas = format === "canvas" && decodedText !== null && /^\s*\{\s*(?:"nodes"\s*:\s*\[\s*\]\s*,\s*"edges"\s*:\s*\[\s*\]\s*)?\}\s*$/.test(decodedText);
                if (!isTrivialEmptyCanvas) {
                  const localMd5 = md5Hex(localBytes);
                  const existingByMd5 = localMd5 ? remoteByMd5.get(localMd5) : null;
                  if (existingByMd5 && nfcKey(joinPrefix(existingByMd5.path)) !== nfcKey(file.path)) {
                    const canonicalPath = joinPrefix(existingByMd5.path);
                    counts.conflicts++;
                    counts.duplicateLocalCopies++;
                    counts.duplicateCopies.push({
                      fileId: existingByMd5.id,
                      duplicatePath: file.path,
                      canonicalPath,
                    });
                    emit("conflict", existingByMd5, file.path, {
                      reason: "duplicate_local_copy",
                      duplicateFileId: existingByMd5.id,
                      duplicateOfPath: canonicalPath,
                    });
                    continue;
                  }
                }
              }
              const localHash = await hashBytes(uploadBytes);
              const payload = { action: "create", path: rel, bindingRevision: listing.bindingRevision, requestId: safeRandomUuid(), format };
              if (format === "binary") payload.base64 = toBase64(uploadBytes);
              else payload.content = decodedText;
              const created = await syncCall(identity, {}, payload, "drive-device-v1", format === "binary" ? { "x-fc-binary": "1" } : {});
              failedCreates.delete(file.path);
              const fid = created.fileId || created.file?.id;
              if (fid) {
                let finalVersion = String(created.revision?.version || "1");
                const createdSha = created.contentSha256 || localHash;
                let finalLocalSha = createdSha;
                let finalRemoteSha = createdSha;
                if (isMdPath(file.path) && !isEditorDirty(file)) {
                  const ensured = await ensureExistingMdProps(file, file.path, uploadBytes, localHash, fid);
                  if (ensured.changed) {
                    finalLocalSha = ensured.sha256;
                    try {
                      const injectedContent = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(ensured.bytes);
                      const upd = await syncCall(identity, {}, {
                        action: "update", fileId: fid, bindingRevision: listing.bindingRevision,
                        requestId: safeRandomUuid(), format: "text",
                        expectedVersion: finalVersion, expectedSha256: createdSha, content: injectedContent,
                      });
                      if (upd?.revision?.version) finalVersion = String(upd.revision.version);
                      finalRemoteSha = finalLocalSha;
                    } catch {
                      // Keep remoteSha256 pointing at createdSha so next sync pushes injected properties cleanly.
                    }
                  }
                }
                if (format === "canvas" && decodedText !== null) cacheCanvasText(fid, file.path, decodedText);
                const cMeta = format === "canvas" ? await canvasMetaPatch(file.path, decodedText) : {};
                remember(file.path, {
                  userId: identity.userId, fileId: fid, bindingRevision: listing.bindingRevision,
                  version: finalVersion, sha256: finalLocalSha, remoteSha256: finalRemoteSha,
                  kind: created.file?.kind || (format === "canvas" ? "canvas" : format === "binary" ? "binary" : "markdown"),
                  canEdit: true, sourcePath: rel, propsVersion: 3, ...cMeta, ...statMeta(vault.getAbstractFileByPath(file.path) || file),
                });
                remoteByLocalKey.set(file.path.normalize("NFC").toLowerCase(), created.file || { id: fid, path: rel });
                counts.created++;
                emit("created_remote", created.file || { id: fid, path: rel }, file.path, { sourcePath: rel });
              }
            } catch (err) {
              if (err?.code === "AUTH_REQUIRED" || err?.code === "ROOT_BINDING_CHANGED") fatal = err;
              else if (err?.code === "SYNC_CANCELLED") break;
              else {
                const isContentLimit = err?.code === "CONTENT_LIMIT" || err?.httpStatus === 413;
                if (isContentLimit) {
                  activeTransport.recordFailure(file.path, err, { cooldownMs: 3_600_000 });
                }
                counts.skipped++;
                failedCreates.set(file.path, {
                  mtime: statMtime,
                  size: statSize,
                  reason: isContentLimit ? "CONTENT_LIMIT" : (err?.code || "create_failed"),
                  retryAfter: Date.now() + (isContentLimit ? 3_600_000 : 30_000),
                });
                emit("skipped", null, file.path, {
                  reason: isContentLimit ? "CONTENT_LIMIT" : (err?.code || "create_failed"),
                  ...(isContentLimit ? { message: err?.message } : {}),
                });
              }
            } finally {
              uploadProgress.settle(file.path, "done");
            }
          }
        }));
        uploadProgress.flush();
        if (fatal) throw fatal;
      }
    }

    for (const file of listing.files.filter(file => !copyable(file) && file?.kind !== "folder" && !file?.[maskedMirror])) {
      counts.skipped++;
      emit("skipped", file, joinPrefix(file.path), { reason: "unsupported" });
    }
    counts.manifestSignature = await computeManifestSignature(listing);
    counts.cancelled = isCancelled();
    counts.safetyGateBlocked = false;
    counts.safetyGate = planSafetyGate;
    counts.quarantined = activeTransport.getQuarantined();
    return counts;
  }

  // Fast 1-file Push (zero 480-file manifest scan when file is already tracked in baseline!).
  async function pushSingleFile({ file, baseline, createBindingRevision, getShareMeta = null, markInternalPath = () => {}, editorContent = null } = {}) {
    if (!(file instanceof TFile)) throw syncError("ACCESS_DENIED");
    const identity = getIdentity();
    if (!identity) throw syncError("AUTH_REQUIRED");
    const encoder = new TextEncoder();
    const isMd = /\.(?:md|markdown)$/i.test(file.path);
    const preferred = canonicalizeRelPath(getLocalRoot());
    const nfcFilePath = canonicalizeRelPath(file.path);
    const rootClass = classifyLocalVaultPath(nfcFilePath, preferred);
    const inRoot = rootClass.inDriveRoot;
    if (!inRoot || isReservedPath(nfcFilePath, preferred) || IGNORED_LOCAL_FILE.test(nfcFilePath) || rootClass.isLegacyFlightClub) {
      throw syncError("ACCESS_DENIED");
    }
    let rel = nfcFilePath;
    if (preferred) {
      const prefSegs = preferred.split("/");
      const fileSegs = nfcFilePath.split("/");
      rel = fileSegs.slice(prefSegs.length).join("/");
    }
    if (!rel || isReservedPath(rel, "")) throw syncError("ACCESS_DENIED");
    const format = formatForExtension(file.path);
    if (!format) throw syncError("SYNC_UNAVAILABLE");

    let rawBytes;
    if (typeof editorContent === "string" && format !== "binary") {
      rawBytes = encoder.encode(editorContent);
    } else {
      rawBytes = new Uint8Array(await vault.readBinary(file));
    }
    if (format === "binary" ? rawBytes.byteLength > 8_388_608 : rawBytes.byteLength > 1_048_576) {
      const limitErr = syncError("CONTENT_LIMIT");
      limitErr.httpStatus = 413;
      activeTransport.recordFailure(baseline?.fileId || file.path, limitErr, { cooldownMs: 3_600_000 });
      throw limitErr;
    }

    const buildPatch = fid => {
      const share = typeof getShareMeta === "function" ? getShareMeta(file.path, fid) : null;
      const siteUrl = siteVaultEditUrl(origin, fid);
      const driveUrl = driveViewUrl(fid);
      return {
        ...(siteUrl ? { site_url: siteUrl } : {}),
        ...(driveUrl ? { drive_url: driveUrl } : {}),
        ...(share?.shareUrl ? { share_url: share.shareUrl } : {}),
        ...(Array.isArray(share?.roles) ? { roles: share.roles } : {}),
        ...(typeof share?.isPublic === "boolean" ? { public: share.isPublic } : {}),
      };
    };

    if (baseline?.fileId && baseline.userId === identity.userId && baseline.kind !== "platform") {
      if (!baseline.canEdit) throw syncError("WRITE_DENIED");
      let uploadBytes = rawBytes;
      let decodedText = null;
      if (format !== "binary") {
        decodedText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBytes);
        if (format === "canvas" && decodedText && !readCanvas(decodedText)) {
          const sanitized = sanitizeCanvasJson(decodedText);
          if (sanitized && readCanvas(sanitized.text)) {
            decodedText = sanitized.text;
            uploadBytes = encoder.encode(decodedText);
          }
        }
        if (isMd && ID.test(baseline.fileId) && !isTemplateFilePath(file.path)) {
          const nextText = upsertYamlProperties(decodedText, buildPatch(baseline.fileId), {
            parseYaml,
            unescapeBodyCallouts: shouldUnescapeCalloutsOnPath(file.path),
          });
          if (nextText !== decodedText) {
            decodedText = nextText;
            uploadBytes = encoder.encode(nextText);
            if (typeof editorContent !== "string") {
              markInternalPath(file.path);
              await safeIo.safeVaultWrite(file, nextText, {
                op: "props_update",
                reason: "push_single_md_props",
                fileId: baseline.fileId,
                textFile: true,
                allowShrink: true,
              });
            }
          }
        }
      }
      const uploadSha = await hashBytes(uploadBytes);
      if (uploadSha === baseline.sha256 && uploadSha === (baseline.remoteSha256 || baseline.sha256)) {
        return { ok: true, status: "unchanged", fileId: baseline.fileId, version: baseline.version, path: file.path };
      }
      if (format === "canvas" && decodedText !== null && typeof isStaleCanvasPush === "function" && isStaleCanvasPush(file, decodedText, baseline)) {
        throw syncError("STALE_CANVAS_VIEW_BLOCKED");
      }
      const expectedRemoteSha = baseline.remoteSha256 || baseline.sha256;
      const tryUpdate = async (ver, sha, contentToSend, bytesToSend) => {
        if (format === "binary") {
          return call(identity, {}, {
            action: "update", fileId: baseline.fileId, bindingRevision: baseline.bindingRevision,
            requestId: safeRandomUuid(), format: "binary",
            expectedVersion: String(ver), expectedSha256: sha, base64: toBase64(bytesToSend),
          }, "drive-device-v1", { "x-fc-binary": "1" });
        }
        return call(identity, {}, {
          action: "update", fileId: baseline.fileId, bindingRevision: baseline.bindingRevision,
          requestId: safeRandomUuid(), format,
          expectedVersion: String(ver), expectedSha256: sha, content: contentToSend,
        });
      };
      try {
        const res = await tryUpdate(baseline.version, expectedRemoteSha, decodedText, uploadBytes);
        const nextVersion = String(res.revision?.version || baseline.version);
        if (extOf(file.path) === "base" && decodedText !== null) cacheBaseText(baseline.fileId, file.path, decodedText);
        if (extOf(file.path) === "canvas" && decodedText !== null) cacheCanvasText(baseline.fileId, file.path, decodedText);
        const cMeta = extOf(file.path) === "canvas" ? await canvasMetaPatch(file.path, decodedText) : {};
        remember(file.path, {
          ...baseline, version: nextVersion, sha256: uploadSha, remoteSha256: uploadSha,
          propsVersion: 3, ...cMeta, ...statMeta(vault.getAbstractFileByPath(file.path) || file),
        });
        return { ok: true, status: "uploaded", fileId: baseline.fileId, version: nextVersion, sha256: uploadSha, path: file.path };
      } catch (err) {
        if (err?.code === "WRITE_RESULT_UNKNOWN") {
          await new Promise(resolve => setTimeout(resolve, 1200));
          try {
            const checkRemote = await call(identity, { file: baseline.fileId, revision: baseline.bindingRevision });
            if (checkRemote?.sha256 === uploadSha && VERSION.test(checkRemote.revision?.version)) {
              const nextVersion = String(checkRemote.revision.version);
              if (extOf(file.path) === "base" && decodedText !== null) cacheBaseText(baseline.fileId, file.path, decodedText);
              if (extOf(file.path) === "canvas" && decodedText !== null) cacheCanvasText(baseline.fileId, file.path, decodedText);
              const cMeta = extOf(file.path) === "canvas" ? await canvasMetaPatch(file.path, decodedText) : {};
              remember(file.path, {
                ...baseline, version: nextVersion, sha256: uploadSha, remoteSha256: uploadSha,
                propsVersion: 3, ...cMeta, ...statMeta(vault.getAbstractFileByPath(file.path) || file),
              });
              return { ok: true, status: "uploaded", fileId: baseline.fileId, version: nextVersion, sha256: uploadSha, path: file.path };
            }
          } catch {}
        }
        if (err?.code === "CONTENT_LIMIT" || err?.httpStatus === 413) {
          activeTransport.recordFailure(baseline.fileId || file.path, err, { cooldownMs: 3_600_000 });
          throw err;
        }
        if (err?.code === "REVISION_CONFLICT" && decodedText !== null) {
          const remote = await call(identity, { file: baseline.fileId, revision: baseline.bindingRevision });
          if (typeof remote?.base64 === "string" && VERSION.test(remote.revision?.version) && SHA.test(remote.sha256)) {
            const remoteBytes = fromBase64(remote.base64);
            const remoteText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(remoteBytes);
            const normLocal = decodedText.replace(/\r\n?/g, "\n");
            const normRemote = remoteText.replace(/\r\n?/g, "\n");
            const ext = extOf(file.path);
            const alreadyEqual = uploadSha === remote.sha256 ||
              normLocal === normRemote ||
              (isMd && normalizeMdForAdoptCompare(normLocal) === normalizeMdForAdoptCompare(normRemote)) ||
              (ext === "canvas" && canvasContentEquals(normLocal, normRemote, { stripMediaUrl: true, ignoreOrder: true }));
            if (alreadyEqual) {
              const nextVersion = String(remote.revision.version);
              if (ext === "base") cacheBaseText(baseline.fileId, file.path, decodedText);
              if (ext === "canvas") cacheCanvasText(baseline.fileId, file.path, normRemote);
              const cMeta = ext === "canvas" ? await canvasMetaPatch(file.path, normRemote) : {};
              remember(file.path, {
                ...baseline, version: nextVersion, sha256: uploadSha, remoteSha256: remote.sha256,
                propsVersion: 3, ...cMeta, ...statMeta(vault.getAbstractFileByPath(file.path) || file),
              });
              return { ok: true, status: "uploaded", reconciled: true, fileId: baseline.fileId, version: nextVersion, sha256: uploadSha, path: file.path };
            }
            let merged = null;
            let allowVerifiedThreeWayShrink = false;
            if (ext === "base") {
              merged = mergeBaseYamlText(baseTextCache.get(baseline.fileId) ?? null, decodedText, remoteText, { preferLocal: true });
            } else if (ext === "canvas") {
              const cachedCanvasBase = canvasBaseCache.get(baseline.fileId) ?? null;
              const cleanLocal = readCanvas(normLocal) ? normLocal : (sanitizeCanvasJson(normLocal)?.text ?? normLocal);
              const allowShrink = await canSafelyShrinkCanvas(baseline.fileId, cleanLocal, baseline, false);
              // Verified 3-way merge: only when a genuine committed base exists AND BOTH local and remote diverged
              // from it, honor intentional peer deletions while ensuring 100% of locally added cards survive.
              const verifiedThreeWay = (
                typeof cachedCanvasBase === "string" &&
                readCanvas(cachedCanvasBase) &&
                !canvasContentEquals(cleanLocal, cachedCanvasBase, { stripMediaUrl: true, ignoreOrder: true }) &&
                !canvasContentEquals(normRemote, cachedCanvasBase, { stripMediaUrl: true, ignoreOrder: true })
              ) ? mergeCanvasJsonText(cachedCanvasBase, cleanLocal, normRemote) : null;
              if (typeof verifiedThreeWay === "string") {
                const baseIds = new Set((readCanvas(cachedCanvasBase)?.nodes || []).map((n) => n.id));
                const localAddedIds = (readCanvas(cleanLocal)?.nodes || []).filter((n) => !baseIds.has(n.id)).map((n) => n.id);
                const mergedIds = new Set((readCanvas(verifiedThreeWay)?.nodes || []).map((n) => n.id));
                if (localAddedIds.every((id) => mergedIds.has(id))) {
                  merged = verifiedThreeWay;
                  allowVerifiedThreeWayShrink = true;
                }
              }
              if (typeof merged !== "string") {
                merged = mergeCanvasBestEffort(cachedCanvasBase, cleanLocal, normRemote, { prefer: "local" });
                const monoMerged = merged ? checkCanvasMonotonicity(cleanLocal, merged) : { shrunk: true, parseError: true };
                if ((monoMerged.shrunk || monoMerged.parseError) && !allowShrink) {
                  merged = mergeCanvasUnion(cleanLocal, normRemote);
                }
              }
              if (typeof merged === "string" && canvasContentEquals(merged, normRemote, { stripMediaUrl: false, ignoreOrder: true })) {
                const monoRem = checkCanvasMonotonicity(cleanLocal, normRemote);
                if ((monoRem.shrunk || monoRem.parseError) && !allowShrink && !allowVerifiedThreeWayShrink) {
                  merged = mergeCanvasUnion(cleanLocal, normRemote);
                } else {
                  const remoteVer = String(remote.revision.version);
                  const remoteNormBytes = encoder.encode(normRemote);
                  const remoteNormSha = await hashBytes(remoteNormBytes);
                  markInternalPath(file.path);
                  await safeIo.safeVaultWrite(file, normRemote, {
                    op: "push_409_adopt",
                    reason: "canvas_remote_adopted",
                    fileId: baseline.fileId,
                    textFile: true,
                    allowShrink: allowShrink || allowVerifiedThreeWayShrink,
                  });
                  notifyCanvasDiskUpdated(file.path, normRemote, { fileId: baseline.fileId, version: remoteVer });
                  cacheCanvasText(baseline.fileId, file.path, normRemote);
                  const cMeta = await canvasMetaPatch(file.path, normRemote);
                  remember(file.path, {
                    ...baseline, version: remoteVer, sha256: remoteNormSha, remoteSha256: remote.sha256,
                    propsVersion: 3, ...cMeta, ...statMeta(vault.getAbstractFileByPath(file.path) || file),
                  });
                  return { ok: true, status: "merged", fileId: baseline.fileId, version: remoteVer, sha256: remoteNormSha, content: normRemote, path: file.path };
                }
              }
            } else if (isMd) {
              const rawMerged = mergeMarkdownUnion(normLocal, normRemote);
              if (typeof rawMerged === "string") {
                merged = ID.test(baseline.fileId) && !isTemplateFilePath(file.path)
                  ? upsertYamlProperties(rawMerged, buildPatch(baseline.fileId), {
                    parseYaml,
                    fallbackText: normLocal,
                    unescapeBodyCallouts: shouldUnescapeCalloutsOnPath(file.path),
                  })
                  : rawMerged;
              }
            }
            if (typeof merged === "string") {
              const mergedBytes = encoder.encode(merged);
              const mergedSha = await hashBytes(mergedBytes);
              const res = await tryUpdate(remote.revision.version, remote.sha256, merged, mergedBytes);
              const nextVersion = String(res.revision?.version || remote.revision.version);
              markInternalPath(file.path);
              await safeIo.safeVaultWrite(file, merged, {
                op: "push_409_merge",
                reason: "push_single_merged",
                fileId: baseline.fileId,
                textFile: true,
                allowShrink: ext !== "canvas" || allowVerifiedThreeWayShrink,
              });
              if (ext === "canvas") notifyCanvasDiskUpdated(file.path, merged, { fileId: baseline.fileId, version: nextVersion });
              if (ext === "base") cacheBaseText(baseline.fileId, file.path, merged);
              if (ext === "canvas") cacheCanvasText(baseline.fileId, file.path, merged);
              const cMeta = ext === "canvas" ? await canvasMetaPatch(file.path, merged) : {};
              remember(file.path, {
                ...baseline, version: nextVersion, sha256: mergedSha, remoteSha256: mergedSha,
                propsVersion: 3, ...cMeta, ...statMeta(vault.getAbstractFileByPath(file.path) || file),
              });
              return { ok: true, status: "merged", fileId: baseline.fileId, version: nextVersion, sha256: mergedSha, content: merged, path: file.path };
            }
          }
        }
        throw err;
      }
    }

    // A new open Canvas or Markdown note already has the paired root revision. The server still checks path, binding and write role.
    const directCreate = !OTHER_ROOT.test(rel) && (format === "canvas" || format === "text") && UUID.test(createBindingRevision || "") && inRoot;
    let listing = directCreate
      ? { canEdit: true, bindingRevision: createBindingRevision }
      : await manifest(identity, { preferCanonicalOnLocalConflict: true });
    if (!listing.canEdit) throw syncError("WRITE_DENIED");
    if (OTHER_ROOT.test(rel) && createBindingRevision && listing.bindingRevision !== createBindingRevision) throw syncError("ROOT_BINDING_CHANGED");
    if (!rel || !validPath(nfc(rel)) || EXCLUDED.test(file.path)) throw syncError("ACCESS_DENIED");
    let decodedText = format !== "binary" ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBytes) : null;
    if (format === "canvas" && decodedText !== null) {
      const origCanvasText = decodedText;
      const prepared = prepareCanvasForCreate(decodedText);
      if (prepared.emptyTransient || prepared.defer) {
        return { ok: false, deferred: true, status: "deferred", reason: "empty_canvas_transient", path: file.path };
      }
      if (prepared.changed) {
        decodedText = prepared.text;
        rawBytes = encoder.encode(decodedText);
        if (typeof editorContent !== "string") {
          markInternalPath(file.path);
          try {
            await safeIo.safeVaultWrite(file, decodedText, {
              op: "canvas_sanitize",
              reason: "push_single_prepare_create",
              textFile: true,
              allowShrink: false,
              processFn: (cur) => (cur === origCanvasText ? decodedText : cur),
            });
          } catch {}
        }
      }
    }
    let lastCreateRequestId = null;
    const buildCreatePayload = (activeListing) => {
      const reqId = safeRandomUuid();
      lastCreateRequestId = reqId;
      const nextPayload = drivePayload(activeListing, { action: "create", path: rel, bindingRevision: activeListing.bindingRevision, requestId: reqId, format });
      if (format === "binary") nextPayload.base64 = toBase64(rawBytes);
      else nextPayload.content = decodedText;
      return nextPayload;
    };
    let created;
    try {
      try {
        created = await call(identity, {}, buildCreatePayload(listing), "drive-device-v1", format === "binary" ? { "x-fc-binary": "1" } : {});
      } catch (innerErr) {
        if (directCreate && innerErr?.code === "ROOT_BINDING_CHANGED") {
          // Root/checkpoint rotated since last cached revision: refresh manifest once and retry create on active root.
          listing = await manifest(identity, { preferCanonicalOnLocalConflict: true });
          if (!listing.canEdit) throw syncError("WRITE_DENIED");
          created = await call(identity, {}, buildCreatePayload(listing), "drive-device-v1", format === "binary" ? { "x-fc-binary": "1" } : {});
        } else {
          throw innerErr;
        }
      }
    } catch (createErr) {
      const capturedConflictId = lastCreateRequestId ? conflictExistingIdsByRequestId.get(lastCreateRequestId) : null;
      if (lastCreateRequestId) conflictExistingIdsByRequestId.delete(lastCreateRequestId);
      if (createErr?.code === "FILE_ALREADY_EXISTS") {
        let existingId = ID.test(String(createErr?.existingFileId || ""))
          ? String(createErr.existingFileId)
          : (ID.test(String(capturedConflictId || "")) ? String(capturedConflictId) : null);
        let adoptRev = listing.bindingRevision || null;
        let remote = null;
        const cleanRelForResolve = stripNestedFlightClubPrefix(rel) || rel;
        const resolveTitle = cleanRelForResolve.split("/").pop() || "";
        const normAlias = (p) => {
          const unwrapped = stripNestedFlightClubPrefix(String(p || ""));
          const canonOther = OTHER_ROOT.test(unwrapped) ? otherPath(unwrapped, "інше") : unwrapped;
          return canonOther.normalize("NFKC").toLocaleLowerCase("uk");
        };
        if (!existingId) {
          let fallbackItems = null;
          try {
            const resolved = await call(identity, {
              ...(cleanRelForResolve ? { resolvePath: cleanRelForResolve } : {}),
              ...(resolveTitle ? { resolveTitle } : {}),
              fallbackTree: "1",
              ...(adoptRev ? { revision: adoptRev } : {}),
            }, undefined, "drive-device-v1", {}, { priority: true });
            if (ID.test(String(resolved?.file?.id || "")) && typeof resolved?.base64 === "string") {
              existingId = String(resolved.file.id);
              remote = resolved;
              adoptRev = resolved.bindingRevision || adoptRev;
            } else if (Array.isArray(resolved?.tree?.items)) {
              fallbackItems = resolved.tree.items;
              adoptRev = resolved.bindingRevision || adoptRev;
            }
          } catch {}
          if (!existingId) {
            let candidates = fallbackItems;
            if (!Array.isArray(candidates)) {
              try {
                const freshListing = await manifest(identity, { priority: true, preferCanonicalOnLocalConflict: true });
                listing = freshListing;
                adoptRev = freshListing.bindingRevision || adoptRev;
                candidates = freshListing.files;
              } catch {}
            }
            const wantKey = normAlias(cleanRelForResolve);
            const matched = (Array.isArray(candidates) ? candidates : [])
              .filter(copyable)
              .find((f) => normAlias(f.path) === wantKey || (f[wirePath] && normAlias(f[wirePath]) === wantKey));
            if (matched && ID.test(String(matched.id || ""))) {
              existingId = String(matched.id);
            }
          }
        }
        if (!existingId) throw createErr;
        if (!remote) {
          remote = await call(identity, { file: existingId, ...(adoptRev ? { revision: adoptRev } : {}) });
        }
        if (remote?.file?.id !== existingId || !VERSION.test(remote?.revision?.version) || !SHA.test(remote?.sha256) || typeof remote?.base64 !== "string") {
          throw createErr;
        }
        const remoteBuf = fromBase64(remote.base64);
        if (await hashBytes(remoteBuf) !== remote.sha256) throw syncError("CONTENT_MISMATCH");
        adoptRev = remote.bindingRevision || adoptRev;
        const remoteVer = String(remote.revision.version);
        const adoptedSourcePath = localOtherPath(nfc(String(remote.file?.path || rel).replace(/^\/+/, "")), { preferCanonicalOnConflict: true });
        const adoptedKind = remote.file?.kind || (format === "canvas" ? "canvas" : format === "binary" ? "binary" : "markdown");
        const canEditAdopted = Boolean(remote.canEdit ?? listing.canEdit ?? true);

        if (format === "canvas" && decodedText !== null) {
          const remoteText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(remoteBuf);
          const normRemote = remoteText.replace(/\r\n?/g, "\n");
          const normLocal = decodedText.replace(/\r\n?/g, "\n");
          const cleanLocal = readCanvas(normLocal) ? normLocal : (sanitizeCanvasJson(normLocal)?.text ?? normLocal);
          let finalText = normRemote;
          let finalVer = remoteVer;
          let finalRemoteSha = remote.sha256;
          const alreadyEqual = canvasContentEquals(cleanLocal, normRemote, { stripMediaUrl: true, ignoreOrder: true });
          if (!alreadyEqual) {
            // M4d FIX: Use strictly additive union merge so 409 FILE_ALREADY_EXISTS NEVER drops local nodes or overwrites with smaller remote!
            const merged = mergeCanvasUnion(cleanLocal, normRemote);
            if (typeof merged !== "string") {
              const { conflictPath } = await safeIo.writeVisibleConflictCopy(file.path, normRemote, { tag: "conflict-remote" });
              return { ok: false, status: "conflict_copy", conflictPath, fileId: existingId, version: remoteVer, bindingRevision: adoptRev, path: file.path };
            }
            finalText = merged;
            if (!canvasContentEquals(merged, normRemote, { stripMediaUrl: false, ignoreOrder: true })) {
              const mergedBytes = encoder.encode(merged);
              const mergedSha = await hashBytes(mergedBytes);
              const upd = await call(identity, {}, {
                action: "update", fileId: existingId, bindingRevision: adoptRev,
                requestId: safeRandomUuid(), format: "canvas",
                expectedVersion: remoteVer, expectedSha256: remote.sha256, content: merged,
              });
              finalVer = String(upd?.revision?.version || remoteVer);
              finalRemoteSha = upd?.contentSha256 || mergedSha;
            }
          }
          if (finalText !== normLocal && typeof editorContent !== "string") {
            if (activeLeaseManager.isLiveProtected(existingId) || activeLeaseManager.isLiveProtected(file.path)) {
              const { conflictPath } = await safeIo.writeVisibleConflictCopy(file.path, finalText, { tag: "conflict-remote" });
              return { ok: false, status: "conflict_copy", conflictPath, fileId: existingId, version: finalVer, bindingRevision: adoptRev, path: file.path };
            }
            markInternalPath(file.path);
            const wr = await safeIo.safeVaultWrite(file, finalText, {
              op: "create_409_adopt",
              reason: "file_already_exists_canvas",
              fileId: existingId,
              textFile: true,
              allowShrink: false,
              onMonotonicityViolation: "conflict_copy",
            });
            if (wr?.blocked) {
              return { ok: false, status: "conflict_copy", conflictPath: wr.conflictPath || null, fileId: existingId, version: finalVer, bindingRevision: adoptRev, path: file.path };
            }
            notifyCanvasDiskUpdated(file.path, finalText, { fileId: existingId, version: finalVer });
          }
          const finalBytes = encoder.encode(finalText);
          const finalSha = await hashBytes(finalBytes);
          cacheCanvasText(existingId, file.path, finalText);
          const cMeta = await canvasMetaPatch(file.path, finalText);
          remember(file.path, {
            userId: identity.userId, fileId: existingId, bindingRevision: adoptRev,
            version: finalVer, sha256: finalSha, remoteSha256: finalRemoteSha,
            kind: "canvas", canEdit: canEditAdopted, sourcePath: adoptedSourcePath, propsVersion: 3,
            ...cMeta, ...statMeta(vault.getAbstractFileByPath(file.path) || file),
          });
          return {
            ok: true, status: "adopted", fileId: existingId, version: finalVer,
            sha256: finalSha, bindingRevision: adoptRev, path: file.path, content: finalText,
          };
        }

        if (format === "text" && decodedText !== null) {
          const remoteText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(remoteBuf);
          const normRemote = remoteText.replace(/\r\n?/g, "\n");
          const normLocal = decodedText.replace(/\r\n?/g, "\n");
          const ext = extOf(file.path);
          let finalText = normRemote;
          let finalVer = remoteVer;
          let finalRemoteSha = remote.sha256;
          const alreadyEqual = normLocal === normRemote || (isMd && normalizeMdForAdoptCompare(normLocal) === normalizeMdForAdoptCompare(normRemote));
          if (!alreadyEqual) {
            const merged = ext === "base"
              ? mergeBaseYamlText(null, decodedText, remoteText, { preferLocal: true })
              : (isMd ? mergeMarkdownUnion(normLocal, normRemote) : null);
            if (typeof merged !== "string") throw createErr;
            finalText = (isMd && ID.test(existingId) && !isTemplateFilePath(file.path))
              ? upsertYamlProperties(merged, buildPatch(existingId), {
                parseYaml, fallbackText: normLocal, unescapeBodyCallouts: shouldUnescapeCalloutsOnPath(file.path),
              })
              : merged;
            if (finalText !== normRemote) {
              const mergedBytes = encoder.encode(finalText);
              const mergedSha = await hashBytes(mergedBytes);
              const upd = await call(identity, {}, {
                action: "update", fileId: existingId, bindingRevision: adoptRev,
                requestId: safeRandomUuid(), format: "text",
                expectedVersion: remoteVer, expectedSha256: remote.sha256, content: finalText,
              });
              finalVer = String(upd?.revision?.version || remoteVer);
              finalRemoteSha = upd?.contentSha256 || mergedSha;
            }
          } else if (isMd && ID.test(existingId) && !isTemplateFilePath(file.path)) {
            finalText = upsertYamlProperties(normRemote, buildPatch(existingId), {
              parseYaml, fallbackText: normLocal, unescapeBodyCallouts: shouldUnescapeCalloutsOnPath(file.path),
            });
          }
          if (finalText !== normLocal && typeof editorContent !== "string") {
            markInternalPath(file.path);
            await safeIo.safeVaultWrite(file, finalText, {
              op: "create_409_adopt",
              reason: "file_already_exists_text",
              fileId: existingId,
              textFile: true,
              allowShrink: true,
            });
          }
          const finalSha = await hashBytes(encoder.encode(finalText));
          if (ext === "base") cacheBaseText(existingId, file.path, finalText);
          remember(file.path, {
            userId: identity.userId, fileId: existingId, bindingRevision: adoptRev,
            version: finalVer, sha256: finalSha, remoteSha256: finalRemoteSha,
            kind: adoptedKind, canEdit: canEditAdopted, sourcePath: adoptedSourcePath, propsVersion: 3,
            ...statMeta(vault.getAbstractFileByPath(file.path) || file),
          });
          return {
            ok: true, status: "adopted", fileId: existingId, version: finalVer,
            sha256: finalSha, bindingRevision: adoptRev, path: file.path, content: finalText,
          };
        }

        if (format === "binary" && await hashBytes(rawBytes) === remote.sha256) {
          remember(file.path, {
            userId: identity.userId, fileId: existingId, bindingRevision: adoptRev,
            version: remoteVer, sha256: remote.sha256, remoteSha256: remote.sha256,
            kind: adoptedKind, canEdit: canEditAdopted, sourcePath: adoptedSourcePath, propsVersion: 3,
            ...statMeta(vault.getAbstractFileByPath(file.path) || file),
          });
          return {
            ok: true, status: "adopted", fileId: existingId, version: remoteVer,
            sha256: remote.sha256, bindingRevision: adoptRev, path: file.path,
          };
        }
        throw createErr;
      }
      if (createErr?.code === "CONTENT_LIMIT" || createErr?.httpStatus === 413) {
        activeTransport.recordFailure(file.path, createErr, { cooldownMs: 3_600_000 });
      }
      throw createErr;
    }
    const fid = created.fileId || created.file?.id;
    const localHash = await hashBytes(rawBytes);
    let finalVersion = String(created.revision?.version || "1");
    let finalSha = created.contentSha256 || localHash;
    let finalRemoteSha = finalSha;
    const createdKind = created.file?.kind || (format === "canvas" ? "canvas" : format === "binary" ? "binary" : "markdown");
    if (fid && format === "canvas" && decodedText !== null) cacheCanvasText(fid, file.path, decodedText);
    const createdCanvasMeta = fid && format === "canvas" ? await canvasMetaPatch(file.path, decodedText) : {};
    if (fid) {
      // Commit baseline immediately after create so overlapping edits already know fileId + version!
      remember(file.path, {
        userId: identity.userId, fileId: fid, bindingRevision: listing.bindingRevision,
        version: finalVersion, sha256: finalSha, remoteSha256: finalRemoteSha,
        kind: createdKind, canEdit: true, sourcePath: rel, propsVersion: 3,
        ...createdCanvasMeta, ...statMeta(vault.getAbstractFileByPath(file.path) || file),
      });
    }
    if (fid && isMd && decodedText !== null && !isTemplateFilePath(file.path)) {
      const patch = buildPatch(fid);
      const patchOpts = { parseYaml, unescapeBodyCallouts: shouldUnescapeCalloutsOnPath(file.path) };
      const nextText = upsertYamlProperties(decodedText, patch, patchOpts);
      if (nextText !== decodedText) {
        let writtenText = nextText;
        markInternalPath(file.path);
        if (typeof vault.process === "function") {
          await safeIo.safeVaultWrite(file, nextText, {
            op: "create_props",
            reason: "post_create_md_props",
            fileId: fid,
            textFile: true,
            allowShrink: true,
            processFn: (current) => {
              const cur = typeof current === "string" ? current : decodedText;
              // Preserve any keystrokes typed during action:"create" RTT instead of clobbering disk with stale nextText!
              writtenText = cur !== decodedText ? upsertYamlProperties(cur, patch, patchOpts) : nextText;
              return writtenText;
            },
          });
        }
        const writtenBytes = encoder.encode(writtenText);
        const writtenSha = await hashBytes(writtenBytes);
        finalSha = writtenSha;
        try {
          const upd = await call(identity, {}, {
            action: "update", fileId: fid, bindingRevision: listing.bindingRevision,
            requestId: safeRandomUuid(), format: "text",
            expectedVersion: finalVersion, expectedSha256: finalRemoteSha, content: writtenText,
          });
          if (upd?.revision?.version) finalVersion = String(upd.revision.version);
          finalRemoteSha = finalSha;
        } catch (updErr) {
          if (updErr?.code === "REVISION_CONFLICT") {
            try {
              const latest = await call(identity, { file: fid, revision: listing.bindingRevision });
              if (typeof latest?.base64 === "string" && VERSION.test(latest.revision?.version) && SHA.test(latest.sha256)) {
                const latestText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fromBase64(latest.base64));
                const mergedText = normalizeMdForAdoptCompare(writtenText) === normalizeMdForAdoptCompare(latestText)
                  ? writtenText
                  : upsertYamlProperties(mergeMarkdownUnion(writtenText, latestText) || writtenText, patch, {
                    ...patchOpts,
                    fallbackText: writtenText,
                  });
                const mergedBytes = encoder.encode(mergedText);
                const mergedSha = await hashBytes(mergedBytes);
                const retryRes = await call(identity, {}, {
                  action: "update", fileId: fid, bindingRevision: listing.bindingRevision,
                  requestId: safeRandomUuid(), format: "text",
                  expectedVersion: String(latest.revision.version), expectedSha256: latest.sha256, content: mergedText,
                });
                if (retryRes?.revision?.version) finalVersion = String(retryRes.revision.version);
                else finalVersion = String(latest.revision.version);
                finalSha = mergedSha;
                finalRemoteSha = mergedSha;
                if (mergedText !== writtenText) {
                  markInternalPath(file.path);
                  await safeIo.safeVaultWrite(file, mergedText, {
                    op: "create_props_merge",
                    reason: "post_create_md_props_merge",
                    fileId: fid,
                    textFile: true,
                    allowShrink: true,
                  });
                }
              }
            } catch {}
          }
        }
      }
    }
    if (fid) {
      remember(file.path, {
        userId: identity.userId, fileId: fid, bindingRevision: listing.bindingRevision,
        version: finalVersion, sha256: finalSha, remoteSha256: finalRemoteSha,
        kind: createdKind,
        canEdit: true, sourcePath: rel, propsVersion: 3, ...createdCanvasMeta, ...statMeta(vault.getAbstractFileByPath(file.path) || file),
      });
    }
    return { ok: true, status: "created", fileId: fid, version: finalVersion, sha256: finalSha, bindingRevision: listing.bindingRevision || null, path: file.path };
  }

  // Fast 1-file Pull (zero 480-file manifest scan; safely archives unpushed local edits before updating!).
  async function pullSingleFile({ file, baseline, getShareMeta = null, markInternalPath = () => {}, archiveLocal = true, skipIfLocalModified = false } = {}) {
    if (!(file instanceof TFile) || !baseline?.fileId) throw syncError("ACCESS_DENIED");
    const identity = getIdentity();
    if (!identity || identity.userId !== baseline.userId) throw syncError("AUTH_REQUIRED");
    const encoder = new TextEncoder();
    const isMd = /\.(?:md|markdown)$/i.test(file.path);
    const remote = await call(identity, { file: baseline.fileId, revision: baseline.bindingRevision });
    if (remote.file?.id !== baseline.fileId || !VERSION.test(remote.revision?.version) || !SHA.test(remote.sha256) || typeof remote.base64 !== "string") {
      throw syncError("SYNC_UNAVAILABLE");
    }
    const remoteBuf = fromBase64(remote.base64);
    if (await hashBytes(remoteBuf) !== remote.sha256) throw syncError("CONTENT_MISMATCH");

    const localBytes = await vault.readBinary(file);
    const localHash = await hashBytes(localBytes);
    const textFile = isTextKind(remote.file.kind || baseline.kind);
    let fallbackText = null;
    if (textFile) {
      try { fallbackText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(localBytes); } catch {}
    }
    let finalBytes = remoteBuf;
    let finalText = null;
    let healedFromGoogleDocs = false;
    if (textFile) {
      const rawRemoteText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(remoteBuf);
      finalText = rawRemoteText;
      if (isMd && ID.test(baseline.fileId) && !isTemplateFilePath(file.path)) {
        const fm = splitFrontmatter(rawRemoteText);
        let fmParsed = null;
        if (fm.hasFrontmatter && fm.yaml.trim() && typeof parseYaml === "function") {
          try {
            const p = parseYaml(fm.yaml);
            if (p && typeof p === "object" && !Array.isArray(p)) fmParsed = p;
          } catch {}
        }
        const wasMangled = fm.hasFrontmatter && isGoogleDocsMangledFrontmatter(fm.yaml, fmParsed);
        const share = typeof getShareMeta === "function" ? getShareMeta(file.path, baseline.fileId) : null;
        const siteUrl = siteVaultEditUrl(origin, baseline.fileId);
        const driveUrl = driveViewUrl(baseline.fileId);
        finalText = upsertYamlProperties(rawRemoteText, {
          ...(siteUrl ? { site_url: siteUrl } : {}),
          ...(driveUrl ? { drive_url: driveUrl } : {}),
          ...(share?.shareUrl ? { share_url: share.shareUrl } : {}),
          ...(Array.isArray(share?.roles) ? { roles: share.roles } : {}),
          ...(typeof share?.isPublic === "boolean" ? { public: share.isPublic } : {}),
        }, {
          parseYaml,
          fallbackText,
          unescapeBodyCallouts: shouldUnescapeCalloutsOnPath(file.path),
        });
        healedFromGoogleDocs = Boolean(wasMangled && finalText !== rawRemoteText);
        const enc = encoder.encode(finalText);
        finalBytes = enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength);
      }
    }
    const finalSha = await hashBytes(finalBytes);
    let remoteVersion = String(remote.revision.version);
    let remoteSha256 = remote.sha256;
    if (healedFromGoogleDocs && finalText !== null && baseline.canEdit) {
      try {
        const upd = await call(identity, {}, {
          action: "update",
          fileId: baseline.fileId,
          bindingRevision: baseline.bindingRevision,
          requestId: safeRandomUuid(),
          format: "text",
          expectedVersion: remoteVersion,
          expectedSha256: remoteSha256,
          content: finalText,
        });
        if (upd?.revision?.version) remoteVersion = String(upd.revision.version);
        remoteSha256 = finalSha;
      } catch {}
    }
    if (localHash === finalSha) {
      remember(file.path, {
        ...baseline, version: remoteVersion, sha256: finalSha, remoteSha256,
        propsVersion: 3, ...statMeta(file),
      });
      return { ok: true, status: "unchanged", fileId: baseline.fileId, version: remoteVersion, content: finalText, healedFromGoogleDocs, path: file.path };
    }
    if (skipIfLocalModified) {
      let localMatchesBaseline = Boolean(
        (baseline.sha256 && localHash === baseline.sha256) ||
        (baseline.remoteSha256 && localHash === baseline.remoteSha256),
      );
      if (!localMatchesBaseline && extOf(file.path) === "canvas" && baseline.canvasCanonicalSha256 && fallbackText !== null) {
        const localCanonSha = await canvasCanonicalSha(fallbackText);
        if (localCanonSha && localCanonSha === baseline.canvasCanonicalSha256) localMatchesBaseline = true;
      }
      if (!localMatchesBaseline) {
        return { ok: true, status: "local_dirty", fileId: baseline.fileId, version: remoteVersion, path: file.path };
      }
    }
    let backupPath = null;
    if (archiveLocal && localHash !== baseline.sha256) {
      const stamp = formatArchiveRunStamp();
      const flatName = flattenArchiveFileName(baseline.sourcePath || file.path);
      const archiveBase = archiveRootDir();
      backupPath = `${archiveBase}/manual-pull/${stamp}/${flatName}`;
      const parts = backupPath.split("/").slice(0, -1);
      for (let i = 1; i <= parts.length; i++) {
        const p = parts.slice(0, i).join("/");
        if (!(vault.getAbstractFileByPath(p) instanceof TFolder)) {
          markInternalPath(p);
          await vault.createFolder(p);
        }
      }
      markInternalPath(backupPath);
      await vault.createBinary(backupPath, localBytes);
    }
    const allowPullShrink = extOf(file.path) !== "canvas" || await canSafelyShrinkCanvas(baseline.fileId, fallbackText || "", baseline, false);
    markInternalPath(file.path);
    const pullWr = await safeIo.safeVaultWrite(file, textFile ? finalText : finalBytes, {
      op: "pull_single",
      reason: "pullSingleFile",
      fileId: baseline.fileId,
      textFile,
      allowShrink: allowPullShrink,
      onMonotonicityViolation: "conflict_copy",
    });
    if (pullWr?.blocked) {
      return { ok: true, status: "conflict_copy", conflictPath: pullWr.conflictPath || null, fileId: baseline.fileId, version: remoteVersion, backupPath: pullWr.conflictPath || backupPath, path: file.path };
    }
    if (extOf(file.path) === "canvas" && finalText !== null) {
      notifyCanvasDiskUpdated(file.path, finalText, { fileId: baseline.fileId, version: remoteVersion, prevDiskSha: localHash });
    }
    if (extOf(file.path) === "base" && finalText !== null) cacheBaseText(baseline.fileId, file.path, finalText);
    if (extOf(file.path) === "canvas" && finalText !== null) cacheCanvasText(baseline.fileId, file.path, finalText);
    const cMeta = extOf(file.path) === "canvas" ? await canvasMetaPatch(file.path, finalText) : {};
    remember(file.path, {
      ...baseline, version: remoteVersion, sha256: finalSha, remoteSha256,
      propsVersion: 3, ...cMeta, ...statMeta(vault.getAbstractFileByPath(file.path) || file),
    });
    return { ok: true, status: "downloaded", fileId: baseline.fileId, version: remoteVersion, backupPath, content: finalText, healedFromGoogleDocs, path: file.path };
  }

  // On-demand 1-file Download by fileId or remotePath (Lane 0 priority pull used by peer teleport & recent-commit fast pull).
  async function pullRemoteFileById({ fileId = null, remotePath = null, remoteTitle = null, bindingRevision = null, getShareMeta = null, markInternalPath = () => {}, cancelToken = null, priority = true } = {}) {
    const flightKey = `pull:${fileId || remotePath || remoteTitle || safeRandomUuid()}`;
    return activeLeaseManager.joinSingleFlight(flightKey, async () => {
    const GONE_CODES = new Set(["TRASHED", "NOT_FOUND", "FILE_NOT_FOUND", "OUTSIDE_VAULT"]);
    const identity = getIdentity();
    if (!identity) throw syncError("AUTH_REQUIRED");
    const encoder = new TextEncoder();
    const preferred = nfc(getLocalRoot());
    const prioOpts = { priority: priority !== false, ...(cancelToken ? { cancelToken } : {}) };
    let targetId = ID.test(String(fileId || "")) ? String(fileId) : null;
    let rev = UUID.test(String(bindingRevision || "")) ? String(bindingRevision) : null;
    let knownCanEdit = true;
    const rawRequestedPath = typeof remotePath === "string" ? remotePath.trim().replace(/^\/+/, "") : "";
    let resolvedRelPath = rawRequestedPath
      ? stripNestedFlightClubPrefix(rawRequestedPath)
      : null;
    const cleanTitle = typeof remoteTitle === "string" && remoteTitle.trim() ? nfc(remoteTitle.trim()) : null;
    let manifestFilesForGuard = null;

    let remote = null;
    if (!targetId) {
      if (!resolvedRelPath && !cleanTitle) return { ok: false, status: "not_on_drive" };
      // Fast server-side index/recent-commit lookup (~25ms); on notFound, legacy FlightClub/ hit, or cache miss ALWAYS fall back to live manifest search!
      let fallbackListing = null;
      try {
        const resolved = await call(identity, {
          ...(resolvedRelPath ? { resolvePath: resolvedRelPath } : {}),
          ...(cleanTitle ? { resolveTitle: cleanTitle } : {}),
          fallbackTree: "1",
          ...(rev ? { revision: rev } : {}),
        }, undefined, "drive-device-v1", {}, prioOpts);
        const resolvedHitPath = String(resolved?.file?.path || "");
        const candidateHitLocal = preferred ? `${preferred}/${resolvedHitPath}` : resolvedHitPath;
        const isLegacyFastHit = /^FlightClub(?:\/|$)/i.test(resolvedHitPath) && (
          foldPath(preferred) === "flightclub" ||
          !/^FlightClub(?:\/|$)/i.test(rawRequestedPath) ||
          isLegacyFlightClubSubtree(candidateHitLocal, preferred)
        );
        if (ID.test(String(resolved?.file?.id || "")) && typeof resolved?.base64 === "string" && !isLegacyFastHit) {
          targetId = String(resolved.file.id);
          resolvedRelPath = resolved.file.path || resolvedRelPath;
          rev = resolved.bindingRevision || rev;
          if (typeof resolved.canEdit === "boolean") knownCanEdit = Boolean(resolved.canEdit);
          remote = resolved;
        } else if (Array.isArray(resolved?.tree?.items)) {
          fallbackListing = {
            bindingRevision: resolved.bindingRevision || rev,
            canEdit: Boolean(resolved.canEdit),
            files: resolved.tree.items.filter((item) => item && item.kind !== "folder"),
          };
        }
      } catch (resolveErr) {
        if (GONE_CODES.has(resolveErr?.code)) return { ok: false, status: "not_on_drive" };
        if (resolveErr?.code !== "INVALID_INPUT" && resolveErr?.code !== "ROOT_BINDING_CHANGED" && resolveErr?.code !== "SYNC_UNAVAILABLE") {
          throw resolveErr;
        }
      }
      if (!targetId) {
        const listing = fallbackListing
          ? adaptListing(fallbackListing, { preferCanonicalOnLocalConflict: true })
          : await manifest(identity, { ...prioOpts, preferCanonicalOnLocalConflict: true });
        rev = listing.bindingRevision || rev;
        knownCanEdit = Boolean(listing.canEdit);
        const allManifestFiles = (listing.files || []).filter(copyable);
        manifestFilesForGuard = allManifestFiles;
        const candidateFiles = allManifestFiles.filter((f) => !isLegacyRemoteFlightClubPath(f.path, preferred, allManifestFiles));
        const norm = p => {
          const stripped = stripNestedFlightClubPrefix(String(p || ""));
          const canonOther = OTHER_ROOT.test(stripped) ? otherPath(stripped, "інше") : stripped;
          return canonOther.normalize("NFKC").toLocaleLowerCase("uk");
        };
        const stripExt = p => String(p || "").replace(/\.(?:md|markdown|canvas|base)$/i, "");
        const explicitNoteExt = name => {
          const m = String(name || "").match(/\.(?:md|markdown|canvas|base)$/i);
          if (!m) return null;
          const e = m[0].toLowerCase();
          return e === ".markdown" ? ".md" : e;
        };
        const wantNorm = norm(localOtherPath(resolvedRelPath || "", { preferCanonicalOnConflict: true }));
        const rawStrippedTail = wantNorm.includes("/") ? wantNorm.split("/").slice(1).join("/") : wantNorm;
        const wantStripped = OTHER_ROOT.test(rawStrippedTail) ? norm(rawStrippedTail) : rawStrippedTail;
        const wantStemPath = stripExt(wantNorm);
        const wantStrippedStemPath = stripExt(wantStripped);
        const wantBase = wantNorm ? (wantNorm.split("/").pop() || "") : "";
        const wantNoteExt = explicitNoteExt(wantBase);
        const allowStem = !wantNoteExt;
        const wantStem = stripExt(wantBase) || stripExt(norm(cleanTitle || ""));
        let matched = null;
        let stemPathMatch = null;
        const baseHits = [];
        const stemHits = [];
        for (const f of candidateFiles) {
          const fp = norm(f.path);
          const fBase = fp.split("/").pop() || "";
          if (wantNoteExt && explicitNoteExt(fBase) !== wantNoteExt) continue;
          const fpStemPath = stripExt(fp);
          if (wantNorm && (fp === wantNorm || fp === wantStripped || fp.endsWith("/" + wantNorm))) {
            matched = f;
            break;
          }
          if (!stemPathMatch && allowStem && wantStemPath && (
            fpStemPath === wantStemPath || fpStemPath === wantStrippedStemPath || fpStemPath.endsWith("/" + wantStemPath)
          )) {
            stemPathMatch = f;
          }
          if (wantBase && fBase === wantBase) baseHits.push(f);
          if (allowStem && wantStem && stripExt(fBase) === wantStem) stemHits.push(f);
        }
        if (!matched && stemPathMatch) matched = stemPathMatch;
        if (!matched && baseHits.length === 1) matched = baseHits[0];
        if (!matched && stemHits.length === 1) matched = stemHits[0];
        if (!matched || !ID.test(String(matched.id || ""))) return { ok: false, status: "not_on_drive" };
        targetId = String(matched.id);
        resolvedRelPath = matched.path;
      }
    }

    if (!remote) {
      if (!rev) {
        const listing = await manifest(identity, { ...prioOpts, preferCanonicalOnLocalConflict: true });
        rev = listing.bindingRevision || null;
        knownCanEdit = Boolean(listing.canEdit);
      }
      try {
        remote = await call(identity, { file: targetId, ...(rev ? { revision: rev } : {}) }, undefined, "drive-device-v1", {}, prioOpts);
      } catch (err) {
        if (GONE_CODES.has(err?.code)) return { ok: false, status: "not_on_drive" };
        if (err?.code === "ROOT_BINDING_CHANGED" || err?.code === "INVALID_INPUT") {
          const listing = await manifest(identity, { ...prioOpts, preferCanonicalOnLocalConflict: true });
          rev = listing.bindingRevision || null;
          knownCanEdit = Boolean(listing.canEdit);
          try {
            remote = await call(identity, { file: targetId, ...(rev ? { revision: rev } : {}) }, undefined, "drive-device-v1", {}, prioOpts);
          } catch (retryErr) {
            if (GONE_CODES.has(retryErr?.code)) return { ok: false, status: "not_on_drive" };
            throw retryErr;
          }
        } else {
          throw err;
        }
      }
    }
    if (remote.file?.id !== targetId || !VERSION.test(remote.revision?.version) || !SHA.test(remote.sha256) || typeof remote.base64 !== "string" || remote.base64.length > 11_400_000) {
      throw syncError("SYNC_UNAVAILABLE");
    }
    const remoteBuf = fromBase64(remote.base64);
    if (await hashBytes(remoteBuf) !== remote.sha256) throw syncError("CONTENT_MISMATCH");

    const rawRel = localOtherPath(nfc(String(remote.file.path || resolvedRelPath || remote.file.name || "").replace(/^\/+/, "")), { preferCanonicalOnConflict: true });
    if (!rawRel || !validPath(rawRel)) throw syncError("ACCESS_DENIED");
    let localPath = preferred ? `${preferred}/${rawRel}` : rawRel;
    if (isReservedPath(rawRel, "") || isReservedPath(localPath, preferred) || EXCLUDED.test(localPath) || isLegacyFlightClubSubtree(localPath, preferred, manifestFilesForGuard)) throw syncError("ACCESS_DENIED");

    // Reuse existing case/NFC-equivalent ancestor folders on disk so fast pulls never spawn duplicate folders (e.g. rnd/ beside RND/).
    const loadedForFolders = typeof vault.getAllLoadedFiles === "function" ? vault.getAllLoadedFiles() : [];
    const existingFoldersByFold = new Map();
    for (const entry of loadedForFolders) {
      if (entry instanceof TFolder && entry.path) {
        const key = nfcKey(entry.path);
        if (!existingFoldersByFold.has(key)) existingFoldersByFold.set(key, entry.path);
      }
    }
    if (localPath.includes("/") && existingFoldersByFold.size > 0) {
      const segs = localPath.split("/");
      const leaf = segs.pop();
      let resolvedDir = "";
      for (const seg of segs) {
        const candidate = resolvedDir ? `${resolvedDir}/${seg}` : seg;
        resolvedDir = existingFoldersByFold.get(nfcKey(candidate)) || candidate;
      }
      localPath = resolvedDir ? `${resolvedDir}/${leaf}` : leaf;
    }

    const kind = remote.file.kind || (extOf(localPath) === "canvas" ? "canvas" : /\.(?:md|markdown)$/i.test(localPath) ? "markdown" : "text");
    const textFile = isTextKind(kind);
    let finalBytes = remoteBuf;
    let finalText = null;
    if (textFile) {
      const rawRemoteText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(remoteBuf);
      finalText = rawRemoteText;
      if (/\.(?:md|markdown)$/i.test(localPath) && ID.test(targetId) && !isTemplateFilePath(localPath)) {
        const share = typeof getShareMeta === "function" ? getShareMeta(localPath, targetId) : null;
        const siteUrl = siteVaultEditUrl(origin, targetId);
        const driveUrl = driveViewUrl(targetId);
        finalText = upsertYamlProperties(rawRemoteText, {
          ...(siteUrl ? { site_url: siteUrl } : {}),
          ...(driveUrl ? { drive_url: driveUrl } : {}),
          ...(share?.shareUrl ? { share_url: share.shareUrl } : {}),
          ...(Array.isArray(share?.roles) ? { roles: share.roles } : {}),
          ...(typeof share?.isPublic === "boolean" ? { public: share.isPublic } : {}),
        }, {
          parseYaml,
          unescapeBodyCallouts: shouldUnescapeCalloutsOnPath(localPath),
        });
        const enc = encoder.encode(finalText);
        finalBytes = enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength);
      }
    }
    const finalSha = await hashBytes(finalBytes);
    const parentParts = localPath.split("/").slice(0, -1);
    for (let i = 1; i <= parentParts.length; i++) {
      const dir = parentParts.slice(0, i).join("/");
      const foldedDir = existingFoldersByFold.get(nfcKey(dir));
      if (!(vault.getAbstractFileByPath(dir) instanceof TFolder) && !(foldedDir && vault.getAbstractFileByPath(foldedDir) instanceof TFolder)) {
        markInternalPath(dir);
        try {
          await vault.createFolder(dir);
          existingFoldersByFold.set(nfcKey(dir), dir);
        } catch {}
      }
    }
    let savedFile = vault.getAbstractFileByPath(localPath);
    const finalRev = String(remote.bindingRevision || rev || "");
    // INV-4 (M2): Gate pullRemoteFileById through safe-vault-io + monotonicity for ALL paths (zero OTHER_ROOT-only bypass!).
    if (savedFile instanceof TFile) {
      let alreadySame = false;
      let existingBytes = null;
      let existingText = null;
      if (typeof vault.readBinary === "function") {
        try {
          existingBytes = await vault.readBinary(savedFile);
          const existingSha = await hashBytes(existingBytes);
          if (existingSha === finalSha || existingSha === remote.sha256) {
            alreadySame = true;
          } else if (textFile && finalText !== null) {
            existingText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(existingBytes);
            if (/\.(?:md|markdown)$/i.test(localPath) && normalizeMdForAdoptCompare(existingText) === normalizeMdForAdoptCompare(finalText)) {
              alreadySame = true;
            } else if (extOf(localPath) === "canvas" && canvasContentEquals(existingText, finalText, { stripMediaUrl: true, ignoreOrder: true })) {
              alreadySame = true;
            }
          }
        } catch {}
      }
      if (alreadySame) {
        if (extOf(localPath) === "canvas" && finalText !== null) cacheCanvasText(targetId, localPath, finalText);
        const cMetaSame = extOf(localPath) === "canvas" ? await canvasMetaPatch(localPath, finalText) : {};
        remember(localPath, {
          userId: identity.userId,
          fileId: targetId,
          bindingRevision: finalRev || null,
          version: String(remote.revision.version),
          sha256: finalSha,
          remoteSha256: remote.sha256,
          kind,
          canEdit: Boolean(remote.canEdit ?? knownCanEdit),
          sourcePath: rawRel,
          propsVersion: 3,
          ...cMetaSame,
          ...statMeta(savedFile),
        });
        return { ok: true, status: "unchanged", fileId: targetId, localPath, file: savedFile, version: String(remote.revision.version), bindingRevision: finalRev || null, content: finalText };
      }
      // Existing local file differs from remote: NEVER blindly overwrite!
      // Preserve REVISION_CONFLICT contract on OTHER_ROOT aliases; for all other paths record WAL pre-image + write visible sibling conflict copy!
      if (OTHER_ROOT.test(rawRel)) throw syncError("REVISION_CONFLICT");
      await safeIo.recordPreImage(savedFile, {
        op: "pull_by_id_blocked",
        reason: "local_diff_preserved",
        fileId: targetId,
        nextBytes: finalBytes,
        nextText: finalText,
      });
      const { conflictPath } = await safeIo.writeVisibleConflictCopy(localPath, textFile ? finalText : finalBytes, { tag: "conflict-remote" });
      return {
        ok: true,
        status: "conflict_copy",
        conflictPath,
        fileId: targetId,
        localPath,
        file: savedFile,
        version: String(remote.revision.version),
        bindingRevision: finalRev || null,
        content: existingText,
      };
    }
    markInternalPath(localPath);
    const createdWr = await safeIo.safeVaultWrite(localPath, textFile ? finalText : finalBytes, {
      op: "pull_by_id_create",
      reason: "pullRemoteFileById",
      fileId: targetId,
      textFile,
      allowShrink: false,
    });
    savedFile = vault.getAbstractFileByPath(localPath) || createdWr?.fileObj || savedFile;
    if (extOf(localPath) === "canvas" && finalText !== null) {
      notifyCanvasDiskUpdated(localPath, finalText, { fileId: targetId, version: String(remote.revision.version) });
    }
    if (extOf(localPath) === "base" && finalText !== null) cacheBaseText(targetId, localPath, finalText);
    if (extOf(localPath) === "canvas" && finalText !== null) cacheCanvasText(targetId, localPath, finalText);
    const cMeta = extOf(localPath) === "canvas" ? await canvasMetaPatch(localPath, finalText) : {};
    remember(localPath, {
      userId: identity.userId,
      fileId: targetId,
      bindingRevision: finalRev || null,
      version: String(remote.revision.version),
      sha256: finalSha,
      remoteSha256: remote.sha256,
      kind,
      canEdit: Boolean(remote.canEdit ?? knownCanEdit),
      sourcePath: rawRel,
      propsVersion: 3,
      ...cMeta,
      ...statMeta(savedFile),
    });
    return { ok: true, status: "downloaded", fileId: targetId, localPath, file: savedFile, version: String(remote.revision.version), bindingRevision: finalRev || null, content: finalText };
    });
  }

  async function cleanupDuplicateLocalCopies({ duplicates = [], markInternalPath = () => {}, forget = () => {} } = {}) {
    let removed = 0, archived = 0, skipped = 0, prunedFolders = 0;
    const parentDirs = new Set();
    const backups = [];
    const runStamp = formatArchiveRunStamp();
    const usedArchiveKeys = new Set();
    for (const item of Array.isArray(duplicates) ? duplicates : []) {
      const dupPath = item?.duplicatePath;
      const canonPath = item?.canonicalPath;
      if (!dupPath || !canonPath || dupPath === canonPath || isReservedPath(dupPath)) {
        skipped++;
        continue;
      }
      const dupFile = vault.getAbstractFileByPath(dupPath);
      const canonFile = vault.getAbstractFileByPath(canonPath);
      if (!(dupFile instanceof TFile) || !(canonFile instanceof TFile)) {
        skipped++;
        continue;
      }
      try {
        const [dupBytes, canonBytes] = await Promise.all([vault.readBinary(dupFile), vault.readBinary(canonFile)]);
        const [dupHash, canonHash] = await Promise.all([hashBytes(dupBytes), hashBytes(canonBytes)]);
        if (dupHash !== canonHash) {
          const archiveBase = archiveRootDir();
          const baseFlat = flattenArchiveFileName(dupPath);
          const dotIdx = baseFlat.lastIndexOf(".");
          const hasExt = dotIdx > 0 && baseFlat.length - dotIdx <= 16;
          const stem = hasExt ? baseFlat.slice(0, dotIdx) : baseFlat;
          const ext = hasExt ? baseFlat.slice(dotIdx) : "";
          let backupPath = "";
          for (let suffix = 1; ; suffix++) {
            const fileName = suffix === 1 ? baseFlat : `${stem} - ${suffix}${ext}`;
            const candidate = `${archiveBase}/duplicates/${runStamp}/${fileName}`;
            const k = candidate.normalize("NFC").toLowerCase();
            if (!usedArchiveKeys.has(k) && !vault.getAbstractFileByPath(candidate)) {
              usedArchiveKeys.add(k);
              backupPath = candidate;
              break;
            }
          }
          const parts = backupPath.split("/").slice(0, -1);
          for (let i = 1; i <= parts.length; i++) {
            const p = parts.slice(0, i).join("/");
            if (!(vault.getAbstractFileByPath(p) instanceof TFolder)) {
              markInternalPath(p);
              await vault.createFolder(p);
            }
          }
          markInternalPath(backupPath);
          await vault.createBinary(backupPath, dupBytes);
          backups.push({ path: dupPath, backupPath, reason: "duplicate_diff_archived" });
          archived++;
        }
        markInternalPath(dupPath);
        if (typeof vault.trash !== "function" && typeof vault.delete !== "function") { skipped++; continue; }
        await safeIo.safeVaultDelete(dupFile, { reason: "cleanup_duplicate_copy" });
        forget(dupPath);
        removed++;
        let dir = dupPath.includes("/") ? dupPath.slice(0, dupPath.lastIndexOf("/")) : "";
        while (dir && !isReservedPath(dir)) {
          parentDirs.add(dir);
          dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
        }
      } catch {
        skipped++;
      }
    }
    const sortedDirs = [...parentDirs].sort((a, b) => b.split("/").length - a.split("/").length);
    const removedDirs = new Set();
    for (const dir of sortedDirs) {
      const folderObj = vault.getAbstractFileByPath(dir);
      if (!(folderObj instanceof TFolder)) continue;
      if (Array.isArray(folderObj.children) && folderObj.children.some(c => c && !removedDirs.has(c.path))) continue;
      const prefixCheck = dir + "/";
      if (vault.getAllLoadedFiles().some(entry => entry?.path && !removedDirs.has(entry.path) && entry.path.startsWith(prefixCheck))) continue;
      markInternalPath(dir);
      if (typeof vault.trash !== "function" && typeof vault.delete !== "function") continue;
      await safeIo.safeVaultDelete(folderObj, { reason: "cleanup_duplicate_empty_folder" });
      removedDirs.add(dir);
      prunedFolders++;
    }
    return { removed, archived, skipped, prunedFolders, backups };
  }

  // Fast atomic 1-file Trash (zero 480-file manifest scan; retries with latest server revision on confirmed delete).
  async function trashSingleFile({ fileId, localPath = "", bindingRevision = null, expectedVersion = "", forceLatestVersion = true, markInternalPath = () => {} } = {}) {
    if (!fileId || !ID.test(String(fileId))) throw syncError("INVALID_INPUT");
    const identity = getIdentity();
    if (!identity) throw syncError("AUTH_REQUIRED");
    let rev = bindingRevision && UUID.test(String(bindingRevision)) ? String(bindingRevision) : null;
    if (!rev) {
      const peek = await peekManifest();
      rev = peek?.bindingRevision && UUID.test(String(peek.bindingRevision)) ? String(peek.bindingRevision) : null;
    }
    if (!rev) throw syncError("SYNC_UNAVAILABLE");

    // If a race re-created the file locally while the confirm modal was open, move the local file to trash cleanly too.
    if (localPath) {
      const localObj = vault.getAbstractFileByPath(localPath);
      if (localObj instanceof TFile) {
        markInternalPath(localPath);
        await safeIo.safeVaultDelete(localObj, { reason: "trash_single_file", fileId: String(fileId) });
      }
    }

    const doTrash = async (ver) => {
      await call(identity, {}, {
        action: "trash",
        fileId: String(fileId),
        bindingRevision: rev,
        requestId: safeRandomUuid(),
        expectedVersion: String(ver),
      });
    };

    let ver = VERSION.test(String(expectedVersion || "")) ? String(expectedVersion) : "";
    if (!ver) {
      try {
        const remote = await call(identity, { file: String(fileId), revision: rev });
        ver = VERSION.test(String(remote?.revision?.version || "")) ? String(remote.revision.version) : "";
      } catch (err) {
        if (err?.code === "TRASHED" || err?.code === "NOT_FOUND" || err?.code === "FILE_NOT_FOUND") {
          return { ok: true, trashed: true, alreadyTrashed: true, fileId: String(fileId), path: localPath };
        }
        throw err;
      }
    }
    if (!ver) throw syncError("SYNC_UNAVAILABLE");

    try {
      await doTrash(ver);
      return { ok: true, trashed: true, fileId: String(fileId), path: localPath };
    } catch (err) {
      if (err?.code === "TRASHED" || err?.code === "NOT_FOUND" || err?.code === "FILE_NOT_FOUND") {
        return { ok: true, trashed: true, alreadyTrashed: true, fileId: String(fileId), path: localPath };
      }
      if (err?.code === "REVISION_CONFLICT" && forceLatestVersion) {
        try {
          const remote = await call(identity, { file: String(fileId), revision: rev });
          const freshVer = String(remote?.revision?.version || "");
          if (!VERSION.test(freshVer)) throw err;
          await doTrash(freshVer);
          return { ok: true, trashed: true, retried: true, fileId: String(fileId), path: localPath };
        } catch (retryErr) {
          if (retryErr?.code === "TRASHED" || retryErr?.code === "NOT_FOUND" || retryErr?.code === "FILE_NOT_FOUND") {
            return { ok: true, trashed: true, alreadyTrashed: true, fileId: String(fileId), path: localPath };
          }
          throw retryErr;
        }
      }
      throw err;
    }
  }

  // Fast atomic 1-folder Trash (atomically moves folder + entire Drive subtree to Trash in one request).
  async function trashSingleFolder({ folderId, localPath = "", bindingRevision = null, onlyIfEmpty = false, markInternalPath = () => {} } = {}) {
    if (!folderId || !ID.test(String(folderId))) throw syncError("INVALID_INPUT");
    const identity = getIdentity();
    if (!identity) throw syncError("AUTH_REQUIRED");
    let rev = bindingRevision && UUID.test(String(bindingRevision)) ? String(bindingRevision) : null;
    if (!rev) {
      const peek = await peekManifest();
      rev = peek?.bindingRevision && UUID.test(String(peek.bindingRevision)) ? String(peek.bindingRevision) : null;
    }
    if (!rev) throw syncError("SYNC_UNAVAILABLE");

    if (localPath) {
      const localObj = vault.getAbstractFileByPath(localPath);
      if (localObj instanceof TFolder) {
        markInternalPath(localPath);
        await safeIo.safeVaultDelete(localObj, { reason: "trash_single_folder", fileId: String(folderId) });
      }
    }

    try {
      const res = await call(identity, {}, {
        action: "trash_folder",
        fileId: String(folderId),
        bindingRevision: rev,
        requestId: safeRandomUuid(),
        onlyIfEmpty: Boolean(onlyIfEmpty),
      });
      return {
        ok: true,
        trashed: Boolean(res?.trashed),
        skipped: res?.skipped || null,
        folder: true,
        fileId: String(folderId),
        path: localPath,
      };
    } catch (err) {
      if (err?.code === "TRASHED" || err?.code === "NOT_FOUND" || err?.code === "FILE_NOT_FOUND" || err?.code === "OUTSIDE_VAULT") {
        return { ok: true, trashed: true, alreadyTrashed: true, folder: true, fileId: String(folderId), path: localPath };
      }
      throw err;
    }
  }

  return {
    preview, previewDesync, peekManifest, pull, sync, pushSingleFile, pullSingleFile, pullRemoteFileById,
    trashSingleFile, trashSingleFolder, cleanupDuplicateLocalCopies, prepare, publish, pullPlatform, publishPlatform,
    platformHistory, inspect, resolveReview,
    clearReviews: () => reviews.clear(),
    clearQuarantines: (opts) => {
      failedCreates.clear();
      failedUpdates.clear();
      activeTransport.clearAllQuarantines(opts);
    },
    cacheCanvasBase: (fileId, text) => cacheCanvasText(fileId, "", text),
    getCachedCanvasBase: (fileId) => (fileId ? (canvasBaseCache.get(fileId) ?? null) : null),
    safeVaultIo: safeIo,
    leaseManager: activeLeaseManager,
    transport: activeTransport,
    stateStore,
    createCancelToken,
  };
}

module.exports = {
  createDriveClient,
  mergeMarkdownUnion,
  extractEmbeddedDriveIdFromText,
  hashBytes,
  md5Hex,
  toBase64,
  platformBinding,
  summarizePlatformNoteUpdate,
  prepareCanvasForCreate,
  validateCanvasDocument,
  mergeCanvasJsonText,
  canvasTextEquals,
  canvasContentEquals,
  canonicalCanvasJson,
  sanitizeCanvasJson,
  readCanvas,
  retainCanvasMedia,
  summarizeCanvasDiff,
  mergeCanvasBestEffort,
  checkCanvasMonotonicity,
  mergeCanvasUnion,
  planCanvasMediaRelink,
  applyCanvasMediaRelink,
  mergeBaseYamlText,
  safeRandomUuid,
  createCancelToken,
  createFileLeaseManager,
  createProgressTracker,
  createVaultStateStore,
  createSafeVaultIo,
  planDriveSync,
  evaluateSafetyGate,
  detectLegacyRootState,
  planRootMigration,
  executeRootMigration,
  stripNestedFlightClubPrefix,
  classifyLocalVaultPath,
  resolveArchiveBase,
  flattenArchiveFileName,
  normalizePlatformText,
  syncCore: {
    paths: syncPaths,
    transport: syncTransport,
    leases: syncLeases,
    vaultStateStore: syncVaultStateStore,
    planner: syncPlanner,
    rootMigration: syncRootMigration,
    safeVaultIo: syncSafeVaultIo,
  },
};
