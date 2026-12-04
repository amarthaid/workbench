import fs from "fs";
import path from "path";
import { z } from "zod";
import { validateCookieRecipe, validateCookieRefresh, validateCookieInstanceBlock } from "@a-workbench/shared";
import type { CookieConfig } from "@a-workbench/shared";
import { config } from "../config";
import { registry, PluginTool } from "./registry";
import { browserPlugin } from "./internal/browser";
import { jotsPlugin } from "./internal/jots";
import { filesPlugin } from "./internal/files";
import { vaultPlugin } from "./internal/vault";
import { spacesPlugin } from "./internal/spaces";
import { INTERNAL_PLUGIN_NAMES } from "./internal-names";

const builtinPlugins = [
  "google-gmail",
  "google-drive",
  "google-sheets",
  "google-calendar",
  "google-gemini",
  "google-docs",
  "google-slides",
  "google-firebase-remote-config",
  "atlassian-jira",
  "atlassian-confluence",
  "atlassian-bitbucket",
  "asana",
  "github",
  "gitlab",
  "slack",
  "newrelic",
  "httpbin-cookie",
  "clevertap",
];

function findPluginsBasePath(): string | undefined {
  const candidates = [
    path.resolve(process.cwd(), "../plugins"),
    path.resolve(process.cwd(), "../../plugins"),
    path.resolve(process.cwd(), "plugins"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function isTool(v: unknown): v is PluginTool {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    "name" in o &&
    "handler" in o &&
    typeof o.handler === "function" &&
    o.inputSchema instanceof z.ZodType
  );
}

// A plugin's tools are named exports when the module graph stays ESM, but a
// CJS-transpiled plugin arrives as a namespace holding `default` (and
// `module.exports`) with the tools nested inside. The server is compiled to CJS
// in the container while plugins load from .ts through tsx, so that is the
// shape it actually sees — every directory-loaded plugin reported zero tools
// because only the top level was searched. unwrapDefault already handles the
// same shape for the manifest.
export function filterTools(module: Record<string, unknown>): PluginTool[] {
  const found = new Map<string, PluginTool>();
  const visit = (candidate: unknown, depth = 0) => {
    if (typeof candidate !== "object" || candidate === null || depth > 2) return;
    for (const v of Object.values(candidate as Record<string, unknown>)) {
      if (isTool(v)) found.set(v.name, v);
    }
    const o = candidate as Record<string, unknown>;
    visit(o.default, depth + 1);
    visit(o["module.exports"], depth + 1);
  };
  visit(module);
  return Array.from(found.values());
}

// Manifests are not schema-validated at load; a broken recipe would otherwise
// surface as a confusing failure on the first dead session. Drop it loudly and
// keep the integration (manual reconnect still works).
export function stripInvalidRecipe(manifest: { name: string; auth: { type: string } }): void {
  if (manifest.auth?.type !== "cookie") return;
  const auth = manifest.auth as CookieConfig;
  // An instance block whose default (or loginUrl) is not on targetDomain
  // would swap the wrong host per connection: drop it, the plugin keeps
  // working pinned to the manifest host.
  let instanceErrs: string[];
  try {
    instanceErrs = validateCookieInstanceBlock(auth);
  } catch (e) {
    instanceErrs = [`validator error: ${e instanceof Error ? e.message : String(e)}`];
  }
  if (instanceErrs.length) {
    console.error(`[plugins] ${manifest.name}: per-connection instance disabled, pinned to the manifest host: ${instanceErrs.join("; ")}`);
    delete auth.instance;
  }
  let errs: string[];
  try {
    errs = validateCookieRecipe(auth);
  } catch (e) {
    // A throwing validator must never fail the integration load.
    errs = [`validator error: ${e instanceof Error ? e.message : String(e)}`];
  }
  if (errs.length) {
    console.warn(`[plugins] ${manifest.name}: reconnect recipe disabled — ${errs.join("; ")}`);
    delete auth.reconnect;
  }
  // session.refresh is checked on its own: a broken refresh block is dropped
  // without touching a valid recipe (calls then go straight to the dead path).
  let refreshErrs: string[];
  try {
    refreshErrs = validateCookieRefresh(auth);
  } catch (e) {
    refreshErrs = [`validator error: ${e instanceof Error ? e.message : String(e)}`];
  }
  if (refreshErrs.length && auth.session) {
    console.warn(`[plugins] ${manifest.name}: session refresh disabled: ${refreshErrs.join("; ")}`);
    delete auth.session.refresh;
  }
}

function unwrapDefault<T extends { name: string; auth: { type: string } }>(mod: Record<string, unknown>): T {
  const d = mod.default as Record<string, unknown> | undefined;
  const manifest = (d && "default" in d ? d.default : mod.default) as T;
  if (manifest) stripInvalidRecipe(manifest);
  return manifest;
}

async function loadBuiltin(pluginName: string, basePath: string): Promise<void> {
  const pluginPath = path.join(basePath, pluginName);

  try {
    const manifestMod = await import(path.join(pluginPath, "manifest.ts"));
    const toolsMod = await import(path.join(pluginPath, "tools/index.ts"));

    registry.register({
      integration: unwrapDefault(manifestMod),
      tools: filterTools(toolsMod),
      dir: pluginPath,
    });
  } catch (e) {
    console.error(`Failed to load built-in plugin ${pluginName}:`, e);
  }
}

export async function loadPlugins(): Promise<void> {
  registerInternalPlugins();

  const basePath = findPluginsBasePath();
  if (basePath) {
    for (const name of builtinPlugins) {
      await loadBuiltin(name, basePath);
    }
  }

  // Dynamically load custom plugins from PLUGINS_DIR. Resolve to an absolute
  // path first: a relative dir (the default "./plugins", and what ships in the
  // container image) would otherwise reach import() as a bare specifier — Node's
  // ESM resolver reads "plugins/slack/manifest.ts" as package "plugins" and
  // throws ERR_MODULE_NOT_FOUND. See findings/2026-05-30-relative-plugins-dir-import.
  const pluginsDir = path.resolve(config.PLUGINS_DIR);
  if (!fs.existsSync(pluginsDir)) return;

  const dirs = fs.readdirSync(pluginsDir).filter((d) =>
    fs.statSync(path.join(pluginsDir, d)).isDirectory()
  );

  for (const dir of dirs) {
    // In the container image PLUGINS_DIR and the built-in base path are the same
    // directory, so every built-in dir would be re-imported here. The built-in
    // loop already registered them; skip to avoid redundant loads.
    if (builtinPlugins.includes(dir)) continue;
    // register() overwrites by name — never let a disk plugin shadow an
    // internal capability.
    if (internalNames.includes(dir)) {
      console.error(`Skipping plugin dir "${dir}": name reserved for internal plugin`);
      continue;
    }
    const pluginPath = path.join(pluginsDir, dir);
    try {
      const manifestMod = await import(path.join(pluginPath, "manifest.ts"));
      const toolsMod = await import(path.join(pluginPath, "tools/index.ts"));
      registry.register({
        integration: unwrapDefault(manifestMod),
        tools: filterTools(toolsMod),
        dir: pluginPath,
      });
      console.log(`Loaded plugin: ${dir}`);
    } catch (e) {
      console.error(`Failed to load plugin ${dir}:`, e);
    }
  }

}

const internalPlugins = [browserPlugin, jotsPlugin, filesPlugin, vaultPlugin, spacesPlugin];
export const internalNames: readonly string[] = INTERNAL_PLUGIN_NAMES;

// Internal capabilities (auth type "none") whose handlers reach into server
// modules (browser-session, jots store, the file workspace, the vault store,
// the spaces store)
// — deliberately NOT part of the plugin ToolContext, so third-party plugins
// can never drive the user's browser or touch those filesystems.
export function registerInternalPlugins(): void {
  for (const plugin of internalPlugins) registry.register(plugin);
}
