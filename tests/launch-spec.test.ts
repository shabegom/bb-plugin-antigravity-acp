import assert from "node:assert/strict";
import test from "node:test";
import {
  agyBridgeLaunchSpec,
  effectiveLaunchArgs,
  effectiveLaunchEnv,
  withAntigravityAuth,
} from "../launch-spec.js";

test("removes the unsupported uid argument on every host", () => {
  assert.deepEqual(effectiveLaunchArgs(["--uid="]), []);
});

test("preserves unrelated launch arguments", () => {
  assert.deepEqual(
    effectiveLaunchArgs(["--uid=", "--verbose"]),
    ["--verbose"],
  );
});

test("selects personal OAuth for Antigravity ACP sessions", () => {
  assert.deepEqual(effectiveLaunchEnv({}), {
    BB_ACP_AUTH_METHOD_ID: "oauth-personal",
  });
});

test("host enforcement preserves launch environment overrides", () => {
  assert.deepEqual(withAntigravityAuth({ CUSTOM: "kept" }), {
    BB_ACP_AUTH_METHOD_ID: "oauth-personal",
    CUSTOM: "kept",
  });
  assert.equal(
    withAntigravityAuth({ BB_ACP_AUTH_METHOD_ID: "gemini-api-key" })
      .BB_ACP_AUTH_METHOD_ID,
    "gemini-api-key",
  );
});

test("preserves configured model defaults in the launch environment", () => {
  assert.deepEqual(
    effectiveLaunchEnv({
      defaultModel: " gemini-3.8-flash ",
      defaultReasoningEffort: " high ",
    }),
    {
      BB_ACP_AUTH_METHOD_ID: "oauth-personal",
      BB_ANTIGRAVITY_DEFAULT_MODEL: "gemini-3.8-flash",
      BB_ANTIGRAVITY_DEFAULT_REASONING: "high",
    },
  );
});

test("asks the Intel agy-acp bridge for the only sign-in it offers", () => {
  const official = {
    command: "agy_acp_server.par",
    args: ["--verbose"],
    env: withAntigravityAuth({ CUSTOM: "kept" }),
  };
  assert.deepEqual(agyBridgeLaunchSpec(official, "agy-acp"), {
    command: "agy-acp",
    args: [],
    env: { CUSTOM: "kept", BB_ACP_AUTH_METHOD_ID: "agy-login" },
  });
  assert.equal(official.env.BB_ACP_AUTH_METHOD_ID, "oauth-personal");
});
