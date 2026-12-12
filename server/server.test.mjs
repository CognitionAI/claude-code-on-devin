import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("./server.mjs", import.meta.url));
const OAUTH = "fake-oauth-token-for-tests";
const API_KEY = "fake-api-key-for-tests";
const TOOL_ERROR = /Claude Code has no working credential.*CLAUDE_CODE_OAUTH_TOKEN/;

const FAKE_CLAUDE = [
  "#!" + process.execPath,
  'const { appendFileSync } = require("node:fs");',
  'appendFileSync("spawned", process.argv.slice(2).join(" ") + "\\n");',
  'if (process.argv[2] === "--version") process.exit(0);',
  'const emit = (event) => console.log(JSON.stringify(event));',
  'let prompt = "";',
  'process.stdin.setEncoding("utf8").on("data", (chunk) => prompt += chunk);',
  'process.stdin.on("end", () => {',
  '  if (prompt !== "hold before init") emit({ type: "system", subtype: "init", session_id: "fake-session" });',
  '  if (prompt.startsWith("hold")) return setInterval(() => {}, 1000);',
  '  const { CLAUDE_CODE_OAUTH_TOKEN: oauth, ANTHROPIC_API_KEY: apiKey } = process.env;',
  '  if (prompt === "fail") {',
  '    console.error("Authentication rejected for " + oauth);',
  '    emit({ type: "result", is_error: true, result: "bad credential " + oauth, errors: [oauth], env: process.env });',
  '    process.exitCode = 1;',
  '  } else {',
  '    const result = oauth && apiKey ? "used both" : oauth ? "used OAuth" : apiKey ? "used API key" : "no credentials";',
  '    emit({ type: "result", result, env: process.env });',
  '  }',
  '});',
].join("\n");

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "claude-code-test-"));
  const servers = [];
  t.after(async () => {
    await Promise.all(servers.map((server) => server.stop()));
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "claude"), FAKE_CLAUDE, { mode: 0o700 });
  return {
    dir,
    start(env) {
      const child = spawn(process.execPath, [SERVER], {
        cwd: dir,
        env: { HOME: dir, PATH: dir, TMPDIR: dir, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const exited = once(child, "exit");
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      let id = 0;
      const server = {
        async stop() {
          child.kill();
          await exited;
        },
        async call(name, args) {
          const requestId = ++id;
          child.stdin.write(JSON.stringify({
            jsonrpc: "2.0",
            id: requestId,
            method: "tools/call",
            params: { name, arguments: args },
          }) + "\n");
          const { value, done } = await lines.next();
          assert.equal(done, false);
          const reply = JSON.parse(value);
          assert.equal(reply.id, requestId);
          return { text: reply.result.content[0].text, isError: reply.result.isError };
        },
        run(prompt, args) {
          return this.call("run_claude_code", { prompt, cwd: dir, ...args });
        },
        get(job_id, wait_seconds) {
          return this.call("get_claude_code_job", { job_id, wait_seconds });
        },
      };
      servers.push(server);
      return server;
    },
  };
}

for (const [label, env, error] of [
  ["default mode without credentials", {}, TOOL_ERROR],
  ["auto with empty credentials", { CLAUDE_CODE_BILLING: "auto", CLAUDE_CODE_OAUTH_TOKEN: "", ANTHROPIC_API_KEY: "" }, TOOL_ERROR],
  ["subscription with only an API key", { CLAUDE_CODE_BILLING: "subscription", ANTHROPIC_API_KEY: API_KEY }, TOOL_ERROR],
  ["api_key with only a subscription token", { CLAUDE_CODE_BILLING: "api_key", CLAUDE_CODE_OAUTH_TOKEN: OAUTH }, /api_key but ANTHROPIC_API_KEY is empty.*Claude Code has no working credential/],
  ["api_key without either credential", { CLAUDE_CODE_BILLING: "api_key" }, TOOL_ERROR],
  ["invalid mode even with a credential", { CLAUDE_CODE_BILLING: "invalid", ANTHROPIC_API_KEY: API_KEY }, /must be auto, subscription, or api_key/],
]) {
  test("run rejects before probing Claude: " + label, { timeout: 5000 }, async (t) => {
    const { dir, start } = fixture(t);
    const response = await start(env).run("work", { wait_seconds: 0 });
    assert.equal(response.isError, true);
    assert.match(response.text, error);
    assert.equal(existsSync(join(dir, "spawned")), false);
  });
}

for (const [mode, expected] of [
  ["auto", "used OAuth"],
  ["subscription", "used OAuth"],
  ["api_key", "used API key"],
]) {
  test("run uses the credential selected by " + mode, { timeout: 5000 }, async (t) => {
    const { start } = fixture(t);
    const response = await start({
      CLAUDE_CODE_BILLING: mode, CLAUDE_CODE_OAUTH_TOKEN: OAUTH, ANTHROPIC_API_KEY: API_KEY,
    }).run("work");
    assert.equal(response.isError, false);
    assert.equal(JSON.parse(response.text).result, expected);
  });
}

test("auto runs with only an API key", { timeout: 5000 }, async (t) => {
  const { start } = fixture(t);
  const response = await start({ ANTHROPIC_API_KEY: API_KEY }).run("work");
  assert.equal(response.isError, false);
  assert.equal(JSON.parse(response.text).result, "used API key");
});

test("completed and failed outcomes survive restart without saved credentials", { timeout: 5000 }, async (t) => {
  const { dir, start } = fixture(t);
  const first = start({ CLAUDE_CODE_OAUTH_TOKEN: OAUTH, ANTHROPIC_API_KEY: API_KEY });
  const completed = JSON.parse((await first.run("work")).text);
  const failed = JSON.parse((await first.run("fail")).text);
  await first.stop();

  const persistedDir = join(dir, readdirSync(dir).find((name) => name.startsWith("claude-code-on-devin-jobs-")));
  for (const { job_id, status } of [completed, failed]) {
    const file = readFileSync(join(persistedDir, job_id + ".json"), "utf8");
    for (const privateValue of [OAUTH, API_KEY, '"CLAUDE_CODE_OAUTH_TOKEN":', '"ANTHROPIC_API_KEY":', '"env"']) {
      assert.equal(file.includes(privateValue), false);
    }
    const saved = JSON.parse(file);
    assert.equal(saved.summary.status, status);
    assert.ok(saved.started_at <= saved.finished_at && saved.finished_at <= saved.updated_at);
  }

  const restarted = start({});
  const recovered = await restarted.get(completed.job_id);
  assert.equal(recovered.isError, false);
  assert.deepEqual(JSON.parse(recovered.text), completed);
  const error = await restarted.get(failed.job_id);
  assert.equal(error.isError, true);
  assert.deepEqual(JSON.parse(error.text), {
    ...failed,
    result: "bad credential [REDACTED]",
    errors: ["[REDACTED]"],
    stderr: "Authentication rejected for [REDACTED]\n",
  });
});

for (const [prompt, resumeId, sessionId] of [
  ["hold after init", undefined, "fake-session"],
  ["hold before init", "previous-session", "previous-session"],
  ["hold before init", undefined, undefined],
]) {
  test("restart reports interruption " + (sessionId ? "with " + sessionId : "without a session ID"), { timeout: 5000 }, async (t) => {
    const { start } = fixture(t);
    const first = start({ CLAUDE_CODE_OAUTH_TOKEN: OAUTH });
    let job = JSON.parse((await first.run(prompt, { wait_seconds: 0, resume_session_id: resumeId })).text);
    const deadline = Date.now() + 2000;
    while (job.session_id !== sessionId && Date.now() < deadline) {
      job = JSON.parse((await first.get(job.job_id, 0.025)).text);
    }
    assert.equal(job.session_id, sessionId);
    assert.equal(job.status, "running");
    await first.stop();

    const restarted = start({});
    const response = await restarted.get(job.job_id);
    assert.equal(response.isError, false);
    const interrupted = JSON.parse(response.text);
    assert.equal(interrupted.status, "interrupted");
    assert.equal(interrupted.session_id, sessionId);
    assert.match(interrupted.next_step, sessionId ? /resume_session_id/ : /No session_id was recorded/);
    assert.deepEqual(await restarted.call("cancel_claude_code_job", { job_id: job.job_id }), response);
  });
}

test("polling an unsaved job still reports an unknown job", { timeout: 5000 }, async (t) => {
  const response = await fixture(t).start({}).get("c7af9dd3-6781-42cc-8c61-4cb1d705bf38");
  assert.equal(response.isError, true);
  assert.match(response.text, /^Unknown job/);
});
