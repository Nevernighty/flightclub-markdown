"use strict";

const RESERVED_LOCAL_ROOT = /^(?:(?:(?:інше|other)\/)?(?:(?:00\s+)?(?:FlightClub Shared|FlightClub Platform|FlightClub Sync Archive)|00\s+FlightClub)(?=\/|$)|\.obsidian|\.trash|\.git|\.makemd|\.space|_fc_conflicts)(?:\/|$)/iu;
const IGNORED_LOCAL_FILE = /(?:^|\/)(?:\.DS_Store|Thumbs\.db|desktop\.ini|~\$[^/]+|[^/]+\.(?:tmp|part|crdownload|bak))$/i;
const WINDOWS_INVALID_SEG = /[. ]$|[<>:"\\|?*\x00-\x1f\x7f]/u;
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const LEGACY_FC_SUBTREE = /^FlightClub(?:\/|$)/i;

// Visually identical Cyrillic letters commonly confused with Latin direction-folder prefixes (e.g. "О - ОСЕРЕДКИ" vs "O - ОСЕРЕДКИ").
const CYRILLIC_TO_LATIN_DIRECTION = Object.freeze({
  "А": "A",
  "В": "B",
  "С": "C",
  "Е": "E",
  "Н": "H",
  "І": "I",
  "К": "K",
  "М": "M",
  "О": "O",
  "Р": "P",
  "Т": "T",
  "Х": "X",
});

function nfc(value) {
  return String(value || "").normalize("NFC");
}

function foldPath(value) {
  return nfc(value).toLocaleLowerCase("uk");
}

function canonicalizeRelPath(value) {
  if (typeof value !== "string") return "";
  return nfc(value)
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+|\/+$/g, "");
}

function isValidVaultPath(value) {
  if (typeof value !== "string" || !value || value.length > 400) return false;
  const normalized = value.normalize("NFC");
  if (value !== normalized) return false;
  return normalized.split("/").every((part) => (
    part.length > 0 &&
    part.length <= 160 &&
    !part.startsWith(".") &&
    !WINDOWS_INVALID_SEG.test(part) &&
    !WINDOWS_RESERVED_NAME.test(part)
  ));
}

function isReservedSystemPath(fullPath) {
  return RESERVED_LOCAL_ROOT.test(canonicalizeRelPath(String(fullPath || "")));
}

function isIgnoredLocalFile(fullPath) {
  return IGNORED_LOCAL_FILE.test(canonicalizeRelPath(String(fullPath || "")));
}

const DIRECTION_ROOT_RE = /^[A-ZА-ЯІЇЄ]\s*-\s*\S/u;

function isLegacyFlightClubSubtree(fullPath, localRoot, remoteFiles) {
  const root = canonicalizeRelPath(String(localRoot || ""));
  if (root) return false;
  const clean = canonicalizeRelPath(String(fullPath || ""));
  if (!LEGACY_FC_SUBTREE.test(clean)) return false;
  if (Array.isArray(remoteFiles) && remoteFiles.length > 0) {
    const hasCanonicalRoot = remoteFiles.some((f) => {
      const rp = canonicalizeRelPath(String(f?.path || ""));
      return rp && (!LEGACY_FC_SUBTREE.test(rp) || DIRECTION_ROOT_RE.test(rp));
    });
    if (!hasCanonicalRoot) return false;
  }
  return true;
}

function resolveRelativeAttachmentPath(parentFilePath, relLink) {
  if (typeof relLink !== "string") return null;
  const raw = nfc(relLink).split(/[?#]/)[0].trim().replace(/\\/g, "/");
  if (!raw) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
  const baseParts = raw.startsWith("/")
    ? []
    : canonicalizeRelPath(String(parentFilePath || "")).split("/").slice(0, -1).filter(Boolean);
  const segments = raw.replace(/^\/+/, "").split("/");
  const out = [...baseParts];
  for (const seg of segments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (!out.length) return null;
      out.pop();
    } else {
      out.push(seg);
    }
  }
  const resolved = out.join("/");
  return resolved ? resolved : null;
}

function detectDirectionHomoglyph(folderName) {
  const clean = canonicalizeRelPath(String(folderName || ""));
  const top = clean.split("/")[0] || "";
  const match = /^([A-ZА-ЯІЇЄ])\s*-\s*(.+)$/u.exec(top);
  if (!match) return { hasHomoglyph: false, canonicalLetter: null, warning: null };
  const letter = match[1];
  const mapped = CYRILLIC_TO_LATIN_DIRECTION[letter];
  if (!mapped) return { hasHomoglyph: false, canonicalLetter: letter, warning: null };
  return {
    hasHomoglyph: true,
    canonicalLetter: mapped,
    warning: `Папка «${top}» починається з кириличної літери «${letter}» замість латинської «${mapped}» — можливий дублікат напрямку.`,
  };
}

function buildCaseCollisionIndex(paths) {
  const map = new Map();
  for (const raw of paths || []) {
    if (typeof raw !== "string" || !raw) continue;
    const key = foldPath(raw);
    let bucket = map.get(key);
    if (!bucket) {
      bucket = [];
      map.set(key, bucket);
    }
    if (!bucket.includes(raw)) bucket.push(raw);
  }
  const collisions = [];
  for (const [key, bucket] of map.entries()) {
    if (bucket.length > 1) collisions.push({ key, paths: [...bucket] });
  }
  return { map, collisions };
}

module.exports = {
  RESERVED_LOCAL_ROOT,
  IGNORED_LOCAL_FILE,
  CYRILLIC_TO_LATIN_DIRECTION,
  nfc,
  foldPath,
  canonicalizeRelPath,
  isValidVaultPath,
  isReservedSystemPath,
  isIgnoredLocalFile,
  isLegacyFlightClubSubtree,
  resolveRelativeAttachmentPath,
  detectDirectionHomoglyph,
  buildCaseCollisionIndex,
};
