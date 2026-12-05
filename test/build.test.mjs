import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const BUILD_SCRIPT = new URL("../scripts/build.mjs", import.meta.url);

const ICON_FILES = [
  "live_card_community.stripchat.png",
  "pad_live_card_community.stripchat.png",
  "tv_community.stripchat_small.png",
  "tv_community.stripchat_big.png",
  "tv_community.stripchat_big_dark.png",
  "tv_community.stripchat_small_dark.png"
];

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function writeJSON(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "angellive-build-test-"));
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "src", "assets"), { recursive: true });
  copyFileSync(BUILD_SCRIPT, join(root, "scripts", "build.mjs"));

  writeFileSync(join(root, "src", "index.js"), "globalThis.LiveParsePlugin = {};\n");
  writeFileSync(join(root, "src", "README.md"), "# fixture\n");
  for (const name of ICON_FILES) {
    writeFileSync(join(root, "src", "assets", name), Buffer.from("fixture-icon-" + name));
  }

  writeJSON(join(root, "src", "manifest.json"), {
    apiVersion: 1,
    pluginId: "community.stripchat",
    entry: "index.js",
    displayName: "Stripchat",
    version: "1.0.0",
    liveTypes: ["stripchat"],
    hostBehavior: { favoriteIdentityKey: "roomId", supportsLiveEndPolling: true },
    changelog: ["fixture entry"]
  });
  writeJSON(join(root, "package.json"), { name: "fixture", version: "1.0.0", private: true });
  writeJSON(join(root, "plugins.json"), {
    apiVersion: 1,
    generatedAt: "2020-01-01T00:00:00Z",
    plugins: [{ pluginId: "community.stripchat" }]
  });
  writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n\n## 1.0.0\n\n- fixture entry\n");
  return root;
}

function runBuild(root, ...args) {
  const result = spawnSync(process.execPath, [join(root, "scripts", "build.mjs"), ...args], {
    encoding: "utf8"
  });
  return {
    status: result.status,
    stdout: result.stdout || "",
    stderr: result.stderr || ""
  };
}

function zipEntries(zipPath) {
  const result = spawnSync("unzip", ["-Z1", zipPath], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().split(/\r?\n/).filter(Boolean).sort();
}

test("build produces a deterministic zip and syncs plugins.json", (t) => {
  const root = makeFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const first = runBuild(root);
  assert.equal(first.status, 0, first.stderr);
  const zipPath = join(root, "stripchat-angellive-plugin-1.0.0.zip");
  const firstSha = sha256(readFileSync(zipPath));
  assert.match(first.stdout, new RegExp("sha256: " + firstSha));

  const entries = zipEntries(zipPath);
  assert.ok(entries.indexOf("index.js") >= 0);
  assert.ok(entries.indexOf("manifest.json") >= 0);
  assert.ok(entries.indexOf("assets/live_card_community.stripchat.png") >= 0);
  assert.equal(entries.some((name) => name.startsWith("scripts/") || name.startsWith("test/")), false);

  const index = JSON.parse(readFileSync(join(root, "plugins.json"), "utf8"));
  const entry = index.plugins[0];
  assert.equal(entry.version, "1.0.0");
  assert.equal(entry.sha256, firstSha);
  assert.deepEqual(entry.changelog, ["fixture entry"]);
  assert.match(entry.zipURL, /stripchat-angellive-plugin-1\.0\.0\.zip$/);
  assert.equal(entry.zipURLs.length, 2);

  const second = runBuild(root);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(sha256(readFileSync(zipPath)), firstSha, "same source must rebuild the same sha256");

  const check = runBuild(root, "--check");
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, new RegExp("校验通过: 1\\.0\\.0 " + firstSha));
});

test("build rejects package.json version drift", (t) => {
  const root = makeFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeJSON(join(root, "package.json"), { name: "fixture", version: "0.9.9" });

  const result = runBuild(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /package\.json 版本未与 manifest 同步/);
});

test("build rejects a missing icon asset", (t) => {
  const root = makeFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  rmSync(join(root, "src", "assets", "tv_community.stripchat_big.png"));

  const result = runBuild(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /缺少图标资源/);
});

test("check rejects a stale release zip", (t) => {
  const root = makeFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(runBuild(root).status, 0);

  writeFileSync(join(root, "src", "index.js"), "globalThis.LiveParsePlugin = { version: 2 };\n");
  const result = runBuild(root, "--check");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /发布包内容过期: index\.js/);
});

test("build rejects a manifest entry other than index.js", (t) => {
  const root = makeFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifestPath = join(root, "src", "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.entry = "main.js";
  writeJSON(manifestPath, manifest);

  const result = runBuild(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /manifest\.entry 必须为 index\.js/);
});

test("check rejects changelog drift and missing changelog sections", (t) => {
  const root = makeFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(runBuild(root).status, 0);

  writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n\n## 1.0.0\n\n- changed entry\n");
  const drift = runBuild(root, "--check");
  assert.equal(drift.status, 1);
  assert.match(drift.stderr, /manifest\.changelog 与 CHANGELOG\.md 当前版本不一致/);

  writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n\n## 0.9.0\n\n- old entry\n");
  const missing = runBuild(root, "--check");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /CHANGELOG\.md 缺少版本 1\.0\.0 的分节/);
});

test("build requires the manifest plugin entry in plugins.json", (t) => {
  const root = makeFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeJSON(join(root, "plugins.json"), {
    apiVersion: 1,
    generatedAt: "2020-01-01T00:00:00Z",
    plugins: [{ pluginId: "community.other" }]
  });

  const result = runBuild(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /plugins\.json 中找不到 community\.stripchat/);
});
