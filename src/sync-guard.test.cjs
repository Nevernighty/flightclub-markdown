"use strict";
// Run beside drive-client.cjs with node --test sync-guard.test.cjs.
// All vault operations and transport responses stay in memory.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { createDriveClient } = require("./drive-client.cjs");
const digest = value => createHash("sha256").update(value).digest("hex");

const original = "> [!info]+ Перевірка\n> A\n";
const draft = original.replace("> A", "> B"); // same mtime and size
const id = "testFileOne01";
const link = `---\ndrive_url: "https://docs.google.com/document/d/${id}/edit"\n---\n`;
const revision = "33333333-3333-4333-8333-333333333333";
const userId = "11111111-1111-4111-8111-111111111111";

class TFolder { constructor(path) { this.path = path; this.children = []; } }
class TFile {
  constructor(path, content) {
    this.path = path;
    this.content = Buffer.from(content);
    this.stat = { mtime: 1000, size: this.content.length };
  }
}
function fixture({ tracked = true, body = original, base = original, status = "trashed",
  fileId = id, bindingRevision = revision, kind = "markdown", duringBackup, duringWal,
  batchRevision = revision, failBackup = false } = {}) {
  const path = kind === "canvas" ? "Steps.canvas" : "Steps.md";
  const file = new TFile(path, body);
  const disk = new Map([[path, file]]), entries = new Map();
  const events = [], posts = [], removed = [], marks = [];
  const change = (body) => { file.content = Buffer.from(body); };
  if (tracked) entries.set(path, { userId, fileId, version: "1", sourcePath: path, kind, bindingRevision,
    sha256: digest(base), remoteSha256: digest(base), localMtime: file.stat.mtime, localSize: file.stat.size });
  let reads = 0;
  const vault = {
    getAllLoadedFiles: () => [...disk.values()], getAbstractFileByPath: p => disk.get(p),
    async createFolder(p) { disk.set(p, new TFolder(p)); },
    async createBinary(p, bytes) {
      if (failBackup) throw new Error("test_archive_unavailable");
      disk.set(p, new TFile(p, bytes)); duringBackup?.({ disk, file, change, entries });
    },
    async readBinary(f) {
      const result = Uint8Array.from(f.content).buffer;
      if (f === file && ++reads === 2) duringWal?.({ disk, file, change });
      return result;
    },
    async trash(f) { removed.push(f.path); disk.delete(f.path); },
  };
  const client = createDriveClient({
    TFile, TFolder, origin: "https://test.invalid",
    app: { vault, workspace: { getLeavesOfType: () => [] }, metadataCache: { getFileCache: () => null } },
    getIdentity: () => ({ userId, token: "fixture" }), remember: (p, row) => entries.set(p, row),
    async requestUrl({ method, url, body }) {
      const params = new URL(url).searchParams;
      if (method === "POST") { posts.push(body); return { status: 409, json: { ok: false } }; }
      if (params.has("checkIds")) {
        return { status: 200, json: { ok: true, bindingRevision: batchRevision, results: { [id]: status } } };
      }
      if (params.has("file")) return { status: status === "not_found" ? 404 : 403,
        json: { ok: false, code: status === "not_found" ? "NOT_FOUND" : "TRASHED" } };
      return { status: 200, json: { ok: true, canEdit: true, bindingRevision: revision,
        rootId: "root-test", tree: { complete: true, truncated: false, items: [] } } };
    },
  });
  const run = opts => client.sync({
    entries, lookup: p => entries.get(p), forget: p => entries.delete(p), onEntry: e => events.push(e),
    markInternalPath: p => marks.push(p), ...opts,
  });
  return { path, file, disk, entries, removed, events, posts, marks, run };
}
function retained(h, body, tracked = true) {
  assert.deepEqual(h.removed, [], "the working note must stay in place");
  assert.equal(h.disk.get(h.path)?.content.toString(), body);
  assert.equal(h.entries.has(h.path), tracked);
  assert.equal(h.events.some(e => e.status === "archived_delete"), false);
  assert.deepEqual(h.posts, [], "never resurrect a deleted note on Drive");
  assert.equal(h.marks.includes(h.path), false, "do not suppress the user's next save");
}
for (const status of ["trashed", "not_found"]) {
  test("tracked callout edited offline stays in place across pull and push / " + status, async () => {
    const h = fixture({ status, body: draft });
    await h.run({ pushLocal: false });
    await h.run({ pushLocal: true });
    retained(h, draft);
    assert.ok(h.events.some(e => e.status === "conflict" && e.reason === "remote_delete_local_edits"));
  });
}
test("pending canvas edits survive deletion on Drive", async () => {
  const body = '{"nodes":[{"id":"x"}],"edges":[]}';
  const h = fixture({ kind: "canvas", body, base: '{"nodes":[],"edges":[]}' });
  await h.run(); retained(h, body);
});
test("confirmed deletion of an unchanged file still archives exactly once", async () => {
  const h = fixture(); const result = await h.run();
  assert.deepEqual(h.removed, [h.path]); assert.equal(h.entries.has(h.path), false);
  assert.equal(result.cleanRemoteDelete, 1);
  assert.equal(h.disk.get(result.backups[0].backupPath)?.content.toString(), original);
});
test("an ACL gap is not a delete", async () => {
  const h = fixture({ status: "policy_excluded" }); await h.run(); retained(h, original);
});
test("invalid tracked file ID is not proof of removal", async () => {
  const h = fixture({ fileId: "?" }); await h.run(); retained(h, original);
});
test("an active live document is not archived", async () => {
  const h = fixture(); await h.run({ isActiveLiveFile: () => true }); retained(h, original);
});
test("a checkIds result for another Drive binding cannot authorize a delete", async () => {
  const h = fixture({ batchRevision: "44444444-4444-4444-8444-444444444444" });
  await assert.rejects(h.run(), { code: "ROOT_BINDING_CHANGED" }); retained(h, original);
});
test("re-binding a path during backup cancels the old deletion", async () => {
  const h = fixture({ duringBackup({ entries, file }) {
    entries.set(file.path, { ...entries.get(file.path), fileId: "replacementFileId" });
  } });
  await h.run(); retained(h, original);
  assert.equal(h.entries.get(h.path).fileId, "replacementFileId");
});
test("dropping a binding during backup cancels the old deletion", async () => {
  const h = fixture({ duringBackup({ entries, file }) { entries.delete(file.path); } });
  await h.run(); retained(h, original, false);
});
test("active typing while a file remains closed to the dirty-editor check is protected", async () => {
  const h = fixture(); await h.run({ isActivelyTyping: () => true }); retained(h, original);
});
for (const key of ["duringBackup", "duringWal"]) {
  test("same-size edit " + key + " cancels automatic trash", async () => {
    const h = fixture({ [key]: ({ change }) => change(draft) }); await h.run(); retained(h, draft);
  });
}
test("renaming a file during backup must not trash the renamed object", async () => {
  const h = fixture({ duringBackup({ disk, file }) {
    disk.delete(file.path); file.path = "Moved.md"; disk.set(file.path, file);
  } });
  await h.run({ pushLocal: false });
  assert.deepEqual(h.removed, []); assert.equal(h.disk.get("Moved.md"), h.file); assert.ok(h.entries.has(h.path));
});
test("a replaced TFile during WAL is not the old note", async () => {
  const h = fixture({ duringWal({ disk, file }) { disk.set(file.path, new TFile(file.path, draft)); } });
  await h.run(); retained(h, draft);
});
test("editing begins after inspection", async () => {
  let editing = false; const h = fixture({ duringBackup() { editing = true; } });
  await h.run({ isEditorDirty: () => editing }); retained(h, original);
});
test("failed archive retains original and binding", async () => {
  const h = fixture({ failBackup: true }); await assert.rejects(h.run(), /test_archive_unavailable/); retained(h, original);
});
test("untracked YAML link plus a 404 cannot delete a fresh note", async () => {
  const body = link + draft;
  const h = fixture({ tracked: false, body, status: "not_found" }); await h.run(); retained(h, body, false);
});
test("untracked YAML note edited during archive is kept without re-upload", async () => {
  const h = fixture({ tracked: false, body: link + original, duringBackup: ({ change }) => change(link + draft) });
  await h.run(); retained(h, link + draft, false);
});
test("stable untracked copy with an explicit trash marker still archives", async () => {
  const h = fixture({ tracked: false, body: link + original }); const result = await h.run();
  assert.deepEqual(h.removed, [h.path]); assert.deepEqual(h.posts, []);
  assert.equal(h.disk.get(result.backups[0].backupPath)?.content.toString(), link + original);
});
