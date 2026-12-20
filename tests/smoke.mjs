import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
async function check(port, env, tests) {
  const base = "http://127.0.0.1:" + port;
  const server = spawn(
    process.execPath,
    [
      "node_modules/next/dist/bin/next",
      "start",
      "-H",
      "127.0.0.1",
      "-p",
      String(port),
    ],
    {
      windowsHide: true,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("Startup timeout")), 20000);
      server.stdout.on("data", (d) => {
        if (String(d).includes("Ready")) {
          clearTimeout(timer);
          resolve();
        }
      });
      server.once("exit", () => {
        clearTimeout(timer);
        reject(Error("Server unavailable"));
      });
    });
    for (const [route, message] of tests) {
      const response = await fetch(base + route);
      const html = await response.text();
      assert.equal(response.status, 200);
      assert.ok(html.includes(message), route + " should show " + message);
      if (message === "Sign in")
        assert.ok(!html.includes("Support ticket routing"));
      console.log(route, message);
    }
  } finally {
    if (server.exitCode === null) {
      const exit = once(server, "exit");
      server.kill();
      await exit;
    }
  }
}
const env = {
  DATABASE_URL: "",
  SUPABASE_URL: "",
  SUPABASE_PUBLISHABLE_KEY: "",
  GROQ_API_KEY: "",
  GEMINI_API_KEY: "",
  GEMINI_CALLS_PER_MINUTE: "8",
  PROVIDER_KEY_ENCRYPTION_KEY: "",
  LOCAL_DEMO: "1",
};
await check(3112, env, [
  ["/", "Local demo"],
  ["/keys", "Personal keys require a signed-in account"],
  ["/runs/new", "Add a key or choose another model."],
  ["/compare", "Compare runs"],
  ["/runs/sample-3", "90%"],
]);
await check(
  3113,
  {
    ...env,
    LOCAL_DEMO: "",
    DATABASE_URL: "postgres://localhost:1/unused",
    SUPABASE_URL: "http://127.0.0.1:1",
    SUPABASE_PUBLISHABLE_KEY: "placeholder",
  },
  [
    ["/", "Sign in"],
    ["/runs/sample-3", "Sign in"],
    ["/datasets/new", "Sign in"],
    ["/keys", "Sign in"],
    ["/runs/new", "Sign in"],
    ["/compare", "Sign in"],
  ],
);
