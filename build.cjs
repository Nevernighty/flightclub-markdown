"use strict";
const fs = require("node:fs");
const path = require("node:path");

const root = __dirname;
const srcDir = path.join(root, "src");
const toLf = (s) => String(s).replace(/\r\n/g, "\n");
const source = toLf(fs.readFileSync(path.join(srcDir, "main.js"), "utf8"));
const input = (name) => toLf(fs.readFileSync(path.join(srcDir, name), "utf8"));

const marker = "__FLIGHTCLUB_LOGO_DATA__";
if (source.split(marker).length !== 2) throw new Error("Expected one logo placeholder");
const logo = fs.readFileSync(path.join(srcDir, "flightclub-logo.png")).toString("base64");

const sync = "/*__FC_TREE_SYNC__*/";
if (source.split(sync).length !== 2) throw new Error("Expected one sync placeholder");
const syncPaths = input("sync/paths.cjs");
const syncTransport = input("sync/transport.cjs");
const syncLeases = input("sync/leases.cjs");
const syncVaultStateStore = input("sync/vault-state-store.cjs");
const syncPlanner = input("sync/planner.cjs");
const syncRootMigration = input("sync/root-migration.cjs");
const syncSafeVaultIo = input("sync/safe-vault-io.cjs");
const planner = input("sync-plan.cjs");
const client = input("sync-client.cjs");
const platformNote = input("platform-note.cjs");
const yamlProps = input("yaml-properties.cjs");
const canvasSync = input("canvas-sync.cjs");
const drive = input("drive-client.cjs");
const bundled = [
  "const [FC_TREE_SYNC, FC_DRIVE_SYNC, FC_YAML_PROPS, FC_CANVAS_SYNC, FC_SAFE_VAULT_IO] = (() => {",
  "const modules = new Map();",
  "const localReq = (id) => {",
  "  if (modules.has(id)) return modules.get(id);",
  "  throw new Error('Unknown bundled sync module: ' + id);",
  "};",
  "const def = (aliases, factory) => {",
  "  const module = { exports: {} };",
  "  factory(module, localReq);",
  "  for (const alias of aliases) modules.set(alias, module.exports);",
  "  return module.exports;",
  "};",
  "def(['./sync-plan.cjs'], (module, require) => {\n" + planner + "\n});",
  "def(['./platform-note.cjs'], (module, require) => {\n" + platformNote + "\n});",
  "const yamlProps = def(['./yaml-properties.cjs'], (module, require) => {\n" + yamlProps + "\n});",
  "const canvasSyncMod = def(['./canvas-sync.cjs', '../canvas-sync.cjs'], (module, require) => {\n" + canvasSync + "\n});",
  "def(['./paths.cjs', './sync/paths.cjs'], (module, require) => {\n" + syncPaths + "\n});",
  "def(['./transport.cjs', './sync/transport.cjs'], (module, require) => {\n" + syncTransport + "\n});",
  "def(['./leases.cjs', './sync/leases.cjs'], (module, require) => {\n" + syncLeases + "\n});",
  "def(['./vault-state-store.cjs', './sync/vault-state-store.cjs'], (module, require) => {\n" + syncVaultStateStore + "\n});",
  "def(['./planner.cjs', './sync/planner.cjs'], (module, require) => {\n" + syncPlanner + "\n});",
  "def(['./root-migration.cjs', './sync/root-migration.cjs'], (module, require) => {\n" + syncRootMigration + "\n});",
  "const safeVaultIoMod = def(['./safe-vault-io.cjs', './sync/safe-vault-io.cjs'], (module, require) => {\n" + syncSafeVaultIo + "\n});",
  "const treeSync = def(['./sync-client.cjs'], (module, require) => {\n" + client + "\n});",
  "const driveSync = def(['./drive-client.cjs'], (module, require) => {\n" + drive + "\n});",
  "return [treeSync, driveSync, yamlProps, canvasSyncMod, safeVaultIoMod];",
  "})();",
].join("\n");

const contextMarker = "/*__FC_CONTEXT_CALLOUTS__*/";
if (source.split(contextMarker).length !== 2) throw new Error("Expected one context callout placeholder");
const contextBundle = "const FC_CONTEXT_CALLOUTS = (() => {\nconst module = { exports: {} };\n" + input("fc-callouts.cjs") + "\nreturn module.exports;\n})();";
const calloutsRenderMarker = "/*__FC_CALLOUTS_RENDER__*/";
if (source.split(calloutsRenderMarker).length !== 2) throw new Error("Expected one callouts render placeholder");
const calloutsRenderBundle = "const FC_CALLOUTS_RENDER = (() => {\nconst module = { exports: {} };\n" + input("fc-callouts-render.cjs") + "\nreturn module.exports;\n})();";
const conflictActionsMarker = "/*__FC_CONFLICT_ACTIONS__*/";
if (source.split(conflictActionsMarker).length !== 2) throw new Error("Expected one conflict actions placeholder");
const conflictActionsBundle = "const FC_CONFLICT_ACTIONS = (() => {\nconst module = { exports: {} };\n" + input("fc-conflict-actions.cjs") + "\nreturn module.exports;\n})();";
const teamPluginsMarker = "/*__FC_TEAM_PLUGINS__*/";
if (source.split(teamPluginsMarker).length !== 2) throw new Error("Expected one team plugins placeholder");
const bundledTeamPlugins = "const FC_TEAM_PLUGINS = (() => {\nconst module = { exports: {} };\n" + input("team-plugins.cjs") + "\nreturn module.exports;\n})();";

const eventPublishMarker = "/*__FC_EVENT_PUBLISH__*/";
if (source.split(eventPublishMarker).length !== 2) throw new Error("Expected one event publish placeholder");
const bundledEventPublish = "const FC_EVENT_PUBLISH = (() => {\nconst module = { exports: {} };\n" + input("event-publish.cjs") + "\nreturn module.exports;\n})();";

const directInstallerMarker = "/*__FC_DIRECT_PLUGIN_INSTALLER__*/";
if (source.split(directInstallerMarker).length !== 2) throw new Error("Expected one direct installer placeholder");
const directInstaller = "const FC_COMMUNITY_BUILD = true;\nconst fcCanDirectInstallCommunityPlugin = () => false;\nconst fcDirectInstallCommunityPlugin = null;\nconst fcOpenExternalBrowser = () => false;";

const updateMarker = "/*__FC_PLUGIN_UPDATE__*/";
if (source.split(updateMarker).length !== 2) throw new Error("Expected one updater placeholder");
const updater = "const FC_PLUGIN_UPDATE = (() => {\nconst module = { exports: {} };\n" + input("plugin-update-community.cjs") + "\nreturn module.exports;\n})();";

const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
if (!source.includes("const PLUGIN_VERSION = " + JSON.stringify(manifest.version) + ";")) {
  throw new Error("Runtime and manifest version must match");
}

const mediaMarker = "/*__FC_MARKDOWN_MEDIA__*/";
if (source.split(mediaMarker).length !== 2) throw new Error("Expected one Markdown media placeholder");
const sharedMedia = input("markdown-youtube.mjs").replace(/^export function /gm, "function ");
const bundledMedia = "const { parseMarkdownYouTube, renderMarkdownYouTube } = (() => {\n" + sharedMedia + "\nreturn { parseMarkdownYouTube, renderMarkdownYouTube };\n})();";

const graphMarker = "/*__FC_GRAPH_INSIGHTS__*/";
if (source.split(graphMarker).length !== 2) throw new Error("Expected one graph insights placeholder");
const insights = input("graph-insights.cjs");

const diffMarker = "/*__FC_MARKDOWN_DIFF__*/";
if (source.split(diffMarker).length !== 2) throw new Error("Expected one Markdown diff placeholder");
const sharedDiff = input("markdown-diff.mjs").replace(/^export function /gm, "function ");
const bundledDiff = "const FC_MARKDOWN_DIFF = (() => {\n" + sharedDiff + "\nreturn { diffMarkdownLines, diffInlineWords };\n})();";

const builtJs = source
  .replace(marker, () => "data:image/png;base64," + logo)
  .replace(sync, () => bundled)
  .replace(contextMarker, () => contextBundle)
  .replace(calloutsRenderMarker, () => calloutsRenderBundle)
  .replace(conflictActionsMarker, () => conflictActionsBundle)
  .replace(teamPluginsMarker, () => bundledTeamPlugins)
  .replace(eventPublishMarker, () => bundledEventPublish)
  .replace(directInstallerMarker, () => directInstaller)
  .replace(updateMarker, () => updater)
  .replace(mediaMarker, () => bundledMedia)
  .replace(diffMarker, () => bundledDiff)
  .replace(graphMarker, () => insights);
fs.writeFileSync(path.join(root, "main.js"), toLf(builtJs), "utf8");

const baseCss = input("styles.css");
const mediaCss = input("markdown-youtube.css");
fs.writeFileSync(path.join(root, "styles.css"), toLf(baseCss + "\n" + mediaCss), "utf8");
