// Host entry: wraps the shared ACP provider bridge, serves cached model metadata, and serves the install/status host RPC.
import fs from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile, spawn } from "node:child_process";
import readline from "node:readline";
import { promisify } from "node:util";
import {
  experimental_acpProviderBridge,
} from "@get-bb/plugin-sdk/provider-bridge/acp";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { agyHostContract } from "./contract.js";
import {
  detectTarget,
  findAgyAcpBridge,
  findAgyBin,
  isDarwinIntel,
  probeLocal,
  runInstall,
} from "./install.js";
import {
  agyBridgeLaunchSpec,
  effectiveLaunchArgs,
  withAntigravityAuth,
} from "./launch-spec.js";
import { getAntigravityProviderUsage } from "./provider-usage.js";

import {
  normalizeModelId,
  normalizeEffort,
  parseRawModels,
  resolveRawModelId,
  FALLBACK_DEFAULT_VARIANT_ID,
  type RawModel,
  type ModelCatalog,
} from "./model-utils.js";

const execFileAsync = promisify(execFile);

const CACHE_FILE = path.join(
  os.homedir(),
  ".bb",
  "plugins",
  "google-antigravity-acp",
  "models-cache.json",
);

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

// Intel Macs have no official Antigravity ACP server. The `agy-acp` bridge
// wraps the local `agy` CLI and speaks ACP, so use it when it is present.
const DARWIN_INTEL_BRIDGE_COMMAND = "agy-acp";

async function resolveDarwinIntelBridge(): Promise<string | null> {
  if (!isDarwinIntel()) return null;
  return findAgyAcpBridge();
}

export function parseAgyModelsOutput(stdout: string): RawModel[] {
  const models: RawModel[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("Fetching")) continue;
    const tab = trimmed.indexOf("\t");
    if (tab < 0) continue;
    const id = trimmed.slice(0, tab).trim();
    const name = trimmed.slice(tab + 1).trim();
    if (id && name) models.push({ id, name });
  }
  return models;
}

async function queryAgyModels(): Promise<RawModel[]> {
  const agyBin = await findAgyBin();
  if (!agyBin) return [];
  try {
    const { stdout } = await execFileAsync(agyBin, ["models"], { timeout: 15_000 });
    return parseAgyModelsOutput(stdout);
  } catch (err) {
    if (process.env.DEBUG) console.error("[acp-antigravity] Failed to query agy models:", err);
    return [];
  }
}

// Per-provider default configurability

function getPreferredDefault(launchEnv?: Record<string, string>): { model: string; effort: string } | null {
  // 1. In-band RPC launchSpec env (works across distributed / remote hosts)
  const envModel = launchEnv?.BB_ANTIGRAVITY_DEFAULT_MODEL || process.env.BB_ANTIGRAVITY_DEFAULT_MODEL;
  const envEffort = launchEnv?.BB_ANTIGRAVITY_DEFAULT_REASONING || process.env.BB_ANTIGRAVITY_DEFAULT_REASONING;
  if (envModel && envModel.trim()) {
    return {
      model: normalizeModelId(envModel),
      effort: normalizeEffort(envEffort || "medium"),
    };
  }

  return null;
}

// Wrap parse to inject settings
function parseWithSettings(rawList: RawModel[], launchEnv?: Record<string, string>): ModelCatalog {
  const pref = getPreferredDefault(launchEnv);
  return parseRawModels(rawList, undefined, pref);
}

// ---- Discovery and caching ------------------------------------------------

let activeCatalog: ModelCatalog = {
  families: new Map(),
  models: [],
  defaultFamilyId: "",
  rawModels: [],
};
let cacheTimestamp = 0;
let discoveryPromise: Promise<void> | null = null;

function loadFromDiskCache(launchEnv?: Record<string, string>): boolean {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const data = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
      if (Array.isArray(data.rawModels) && data.rawModels.length > 0) {
        activeCatalog = parseWithSettings(data.rawModels, launchEnv);
        cacheTimestamp = typeof data.timestamp === "number" ? data.timestamp : 0;
        return true;
      }
    }
  } catch (err) {
    if (process.env.DEBUG) console.error("[acp-antigravity] Failed loading disk cache:", err);
  }
  return false;
}

function saveToDiskCache(rawModels: RawModel[]) {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ rawModels, timestamp: cacheTimestamp }), "utf8");
  } catch (err) {
    if (process.env.DEBUG) console.error("[acp-antigravity] Failed saving disk cache:", err);
  }
}

async function queryAcpServer(
  command: string,
  args: string[],
  env: Record<string, string>,
): Promise<RawModel[]> {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "ignore"],
    });

    const rl = readline.createInterface({ input: proc.stdout });
    let nextId = 1;
    const pending = new Map<number, { resolve: (val: any) => void; reject: (err: any) => void }>();

    const timeout = setTimeout(() => {
      proc.kill();
      reject(new Error("ACP server query timed out"));
    }, 15000);

    rl.on("line", (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message));
          else entry.resolve(msg.result);
        }
      } catch {}
    });

    function send(method: string, params: any) {
      const id = nextId++;
      return new Promise((res, rej) => {
        pending.set(id, { resolve: res, reject: rej });
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    }

    (async () => {
      try {
        await send("initialize", {
          protocolVersion: 1,
          clientInfo: { name: "bb", version: "1.0.0" },
          clientCapabilities: {},
        });
        const session: any = await send("session/new", { cwd: process.cwd(), mcpServers: [] });
        const modelOption = session?.configOptions?.find((c: any) => c.id === "model");
        let rawList = (modelOption?.options ?? []).map((o: any) => ({
          id: o.value,
          name: o.name ?? o.value,
        }));
        // The agy-acp bridge does not advertise models via configOptions; ask
        // the `agy` CLI directly when the server came up empty.
        if (rawList.length === 0) {
          rawList = await queryAgyModels();
        }
        clearTimeout(timeout);
        proc.kill();
        resolve(rawList);
      } catch (err) {
        clearTimeout(timeout);
        proc.kill();
        reject(err);
      }
    })();
  });
}

async function refreshModels(launchSpec?: { command: string; args: string[]; env: Record<string, string> }) {
  if (discoveryPromise) return discoveryPromise;
  const cmd = launchSpec?.command || "agy_acp_server.par";
  const args = launchSpec?.args || [];
  const env = launchSpec?.env || {};

  discoveryPromise = queryAcpServer(cmd, args, env)
    .then((rawList) => {
      if (rawList.length > 0) {
        activeCatalog = parseWithSettings(rawList, env);
        cacheTimestamp = Date.now();
        saveToDiskCache(rawList);
      }
    })
    .catch((err) => {
      if (process.env.DEBUG) console.error("[acp-antigravity] Failed refreshing models:", err);
    })
    .finally(() => {
      discoveryPromise = null;
    });

  return discoveryPromise;
}

// Attempt initial load from disk cache
loadFromDiskCache();

export const experimental_providerBridge = {
  experimental_apiVersion: 1 as const,
  handleLine: async (line: string) => {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") {
        const launchSpec =
          parsed.params?.providerOptions?.acpLaunchSpec ??
          parsed.params?.options?.providerOptions?.acpLaunchSpec;
        if (parsed.method === "provider/usage") {
          process.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: getAntigravityProviderUsage(),
            }) + "\n",
          );
          return;
        }

        if (parsed.method === "model/list") {
          loadFromDiskCache();
          // Discovery can authenticate. Only execution requests below may call it.
          const catalog = parseWithSettings(
            activeCatalog.rawModels.length > 0
              ? activeCatalog.rawModels
              : [{ id: FALLBACK_DEFAULT_VARIANT_ID, name: "Gemini 3.8 Flash (Medium)" }],
            launchSpec?.env,
          );

          process.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: {
                models: catalog.models,
                selectedOnlyModels: [],
              },
            }) + "\n",
          );
          return;
        }

        if (launchSpec && Array.isArray(launchSpec.args)) {
          launchSpec.args = effectiveLaunchArgs(launchSpec.args);
          // Enforce auth selection at the execution-host boundary too. This
          // also covers a server registration cached across a plugin reload.
          launchSpec.env = withAntigravityAuth(launchSpec.env ?? {});

          // Intel Macs have no official ACP server. Route to the local
          // agy-acp bridge when the official binary is absent.
          if (isDarwinIntel()) {
            const bridge = await resolveDarwinIntelBridge();
            if (bridge) {
              Object.assign(
                launchSpec,
                agyBridgeLaunchSpec(launchSpec, DARWIN_INTEL_BRIDGE_COMMAND),
              );
            }
          }

          line = JSON.stringify(parsed);
        }

        if (
          (parsed.method === "turn/start" || parsed.method === "turn/steer") &&
          typeof parsed.params?.options?.model === "string" &&
          parsed.params.options.model.trim()
        ) {
          // A per-turn model override goes through the same Google-only resolution as thread start.
          if (activeCatalog.rawModels.length === 0) loadFromDiskCache(launchSpec?.env);
          parsed.params.options.model = resolveRawModelId(
            parsed.params.options.model,
            parsed.params.options.reasoningLevel,
            activeCatalog,
          );
          line = JSON.stringify(parsed);
        }

        if (
          parsed.method === "thread/start" ||
          parsed.method === "thread/resume" ||
          parsed.method === "thread/fork"
        ) {
          if (!parsed.params.options) {
            parsed.params.options = {};
          }
          loadFromDiskCache(launchSpec?.env);
          if (launchSpec && Date.now() - cacheTimestamp > CACHE_TTL_MS) {
            await refreshModels(launchSpec);
          }
          const resolved = resolveRawModelId(
            parsed.params.options.model,
            parsed.params.options.reasoningLevel,
            activeCatalog,
          );
          parsed.params.options.model = resolved;
          line = JSON.stringify(parsed);
        }
      }
    } catch (err) {
      if (process.env.DEBUG) console.error("[acp-antigravity] Error in handleLine:", err);
    }
    return experimental_acpProviderBridge.handleLine(line);
  },
  onClose: () => {
    return experimental_acpProviderBridge.onClose?.();
  },
};

export default experimental_defineHostEntry({
  contract: agyHostContract,
  handlers: {
    probe: async () => {
      return probeLocal();
    },
    install: async (params) => {
      return runInstall({
        installDir: params.installDir,
        binDir: params.binDir,
        force: params.force,
        updatePath: params.updatePath,
        source: params.source,
      });
    },
  },
});
