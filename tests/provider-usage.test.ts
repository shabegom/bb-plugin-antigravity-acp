import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

for (const cached of [false, true]) {
  test(`background model and usage RPCs are passive with a ${cached ? "stale" : "cold"} cache`, () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "antigravity-metadata-"));
    try {
      const bin = path.join(home, "bin");
      const marker = path.join(home, "launched");
      mkdirSync(bin);
      for (const command of ["agy", "agy-acp", "agy_acp_server.par"]) {
        writeFileSync(path.join(bin, command), '#!/bin/sh\ntouch "$PROBE_MARKER"\nexit 1\n', { mode: 0o755 });
      }

      const cache = path.join(home, ".bb/plugins/google-antigravity-acp/models-cache.json");
      const content = JSON.stringify({
        timestamp: 1,
        rawModels: [
          { id: "gemini-3.1-pro-high", name: "Gemini 3.1 Pro (High)" },
          { id: "claude-opus-high", name: "Claude Opus (High)" },
        ],
      });
      if (cached) {
        mkdirSync(path.dirname(cache), { recursive: true });
        writeFileSync(cache, content);
      }

      const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        import { experimental_providerBridge as bridge } from "./host.ts";
        const acpLaunchSpec = { command: "agy_acp_server.par", args: [], env: {} };
        for (const [id, method] of [[1, "model/list"], [2, "provider/usage"]]) {
          await bridge.handleLine(JSON.stringify({
            jsonrpc: "2.0", id, method, params: { providerOptions: { acpLaunchSpec } },
          }));
        }
        await bridge.onClose();
      `], {
        env: { ...process.env, HOME: home, USERPROFILE: home, PATH: `${bin}${path.delimiter}${process.env.PATH}`, PROBE_MARKER: marker },
        encoding: "utf8",
        timeout: 5_000,
      });

      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
      assert.equal(existsSync(marker), false);
      const [models, usage] = child.stdout.trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(models.id, 1);
      assert.deepEqual(models.result.models.map((model: { model: string }) => model.model), [
        cached ? "gemini-3.1-pro" : "gemini-3.8-flash",
      ]);
      assert.equal(models.result.models[0].isDefault, true);
      assert.equal(usage.id, 2);
      assert.equal(usage.result.supported, true);
      assert.equal(usage.result.usage.status, "error");
      assert.equal(usage.result.usage.accountEmail, null);
      assert.equal(usage.result.usage.windows, undefined);
      assert.equal(existsSync(cache), cached);
      if (cached) assert.equal(readFileSync(cache, "utf8"), content);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}
