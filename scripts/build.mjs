#!/usr/bin/env node
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = join(ROOT, "src");
const ASSETS_DIR = join(SRC_DIR, "assets");
const MANIFEST_PATH = join(SRC_DIR, "manifest.json");
const PLUGINS_PATH = join(ROOT, "plugins.json");
const PACKAGE_PATH = join(ROOT, "package.json");
const CHANGELOG_PATH = join(ROOT, "CHANGELOG.md");
const RAW_BASE = "https://raw.githubusercontent.com/shi113/AngelLive-Stripchat/main";
const CHECK_ONLY = process.argv.includes("--check");
// 固定 zip 内文件时间戳，保证同一份源码在不同机器、不同时间构建出相同 sha256。
const FIXED_MTIME = new Date("2020-01-01T00:00:00Z");
const ICON_FILES = {
  icon: "live_card_community.stripchat.png",
  iosIcon: "live_card_community.stripchat.png",
  macosIcon: "pad_live_card_community.stripchat.png",
  tvosIcon: "tv_community.stripchat_small.png",
  tvosBigIcon: "tv_community.stripchat_big.png",
  tvosSmallIcon: "tv_community.stripchat_small.png",
  tvosBigIconDark: "tv_community.stripchat_big_dark.png",
  tvosSmallIconDark: "tv_community.stripchat_small_dark.png"
};

function fail(message) {
  console.error("build: " + message);
  process.exit(1);
}

function readJSON(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail("无法读取 " + relative(ROOT, path) + ": " + error.message);
  }
}

function writeJSON(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function listFiles(dir, base = dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFiles(full, base));
    } else if (entry.isFile()) {
      const name = relative(base, full).split(sep).join("/");
      const parts = name.split("/");
      if (parts.indexOf(".DS_Store") >= 0 || parts.indexOf("__MACOSX") >= 0) continue;
      files.push(name);
    }
  }
  return files.sort();
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, Object.assign({ encoding: null }, options));
  if (result.error) {
    fail("无法运行 " + command + "（请先安装 zip/unzip）: " + result.error.message);
  }
  if (result.status !== 0) {
    const stderr = result.stderr ? result.stderr.toString("utf8").trim() : "";
    fail(command + " 执行失败" + (stderr ? ": " + stderr : ""));
  }
  return result.stdout;
}

function zipEntries(zipPath) {
  const output = run("unzip", ["-Z1", zipPath], { encoding: "utf8" });
  return output.trim().split(/\r?\n/).filter((name) => name && !name.endsWith("/")).sort();
}

function readZipEntry(zipPath, name) {
  return run("unzip", ["-p", zipPath, name], { maxBuffer: 32 * 1024 * 1024 });
}

// CHANGELOG.md 是历史唯一来源；manifest 与 plugins.json 只保留当前版本的条目。
function changelogFor(version) {
  assert(existsSync(CHANGELOG_PATH), "缺少 CHANGELOG.md");
  const lines = readFileSync(CHANGELOG_PATH, "utf8").split(/\r?\n/);
  let capturing = false;
  let found = false;
  const items = [];
  for (const raw of lines) {
    const line = raw.trim();
    const heading = line.match(/^##\s+v?(\d+\.\d+\.\d+)\b/);
    if (heading) {
      capturing = heading[1] === version;
      found = found || capturing;
      continue;
    }
    if (!capturing) continue;
    if (line.indexOf("- ") === 0) {
      const item = line.slice(2).trim();
      if (item) items.push(item);
    }
  }
  assert(found, "CHANGELOG.md 缺少版本 " + version + " 的分节");
  assert(items.length > 0, "CHANGELOG.md 版本 " + version + " 没有条目");
  return items;
}

function iconMetadata() {
  const metadata = {};
  for (const field of Object.keys(ICON_FILES)) {
    const file = ICON_FILES[field];
    assert(existsSync(join(ASSETS_DIR, file)), "缺少图标资源: src/assets/" + file);
    // icon 是 URL，平台字段是宿主资源标识（不带扩展名）。
    metadata[field] = field === "icon"
      ? RAW_BASE + "/src/assets/" + file
      : file.replace(/\.png$/i, "");
  }
  return metadata;
}

function validateManifest() {
  assert(existsSync(MANIFEST_PATH), "缺少 src/manifest.json");
  assert(existsSync(join(SRC_DIR, "index.js")), "缺少 src/index.js");
  assert(existsSync(join(SRC_DIR, "README.md")), "缺少 src/README.md");
  assert(existsSync(ASSETS_DIR), "缺少 src/assets");

  const manifest = readJSON(MANIFEST_PATH);
  assert(manifest.apiVersion === 1, "manifest.apiVersion 必须为 1");
  assert(typeof manifest.pluginId === "string" && manifest.pluginId, "manifest.pluginId 不能为空");
  assert(manifest.entry === "index.js", "manifest.entry 必须为 index.js");
  assert(/^\d+\.\d+\.\d+$/.test(manifest.version || ""), "manifest.version 必须为 x.y.z");
  assert(Array.isArray(manifest.liveTypes) && manifest.liveTypes.indexOf("stripchat") >= 0, "manifest.liveTypes 缺少 stripchat");
  assert(
    manifest.hostBehavior && manifest.hostBehavior.favoriteIdentityKey === "roomId",
    "manifest.hostBehavior.favoriteIdentityKey 必须为 roomId"
  );
  if (manifest.minHostVersion !== undefined) {
    assert(/^\d+\.\d+\.\d+$/.test(manifest.minHostVersion), "manifest.minHostVersion 必须为 x.y.z");
  }

  const changelog = changelogFor(manifest.version);
  if (CHECK_ONLY) {
    assert(
      JSON.stringify(manifest.changelog) === JSON.stringify(changelog),
      "manifest.changelog 与 CHANGELOG.md 当前版本不一致"
    );
  } else {
    manifest.changelog = changelog;
    writeJSON(MANIFEST_PATH, manifest);
  }

  iconMetadata();
  return manifest;
}

function validatePackageVersion(manifest) {
  if (!existsSync(PACKAGE_PATH)) return;
  const pkg = readJSON(PACKAGE_PATH);
  assert(pkg.version === manifest.version, "package.json 版本未与 manifest 同步");
}

function expectedFiles() {
  return listFiles(SRC_DIR);
}

function verifyZip(zipPath, manifest) {
  assert(existsSync(zipPath), "发布包不存在: " + relative(ROOT, zipPath));

  const expected = expectedFiles();
  const actual = zipEntries(zipPath);
  assert(JSON.stringify(actual) === JSON.stringify(expected), "发布包文件列表与 src 不一致\n期望: " + expected.join(", ") + "\n实际: " + actual.join(", "));

  for (const name of expected) {
    const source = readFileSync(join(SRC_DIR, name));
    const packed = readZipEntry(zipPath, name);
    assert(sha256(source) === sha256(packed), "发布包内容过期: " + name);
  }

  const packedManifest = JSON.parse(readZipEntry(zipPath, "manifest.json").toString("utf8"));
  assert(packedManifest.version === manifest.version, "发布包 manifest 版本与 src 不一致");
  assert(packedManifest.pluginId === manifest.pluginId, "发布包 manifest 插件 ID 与 src 不一致");
}

function verifyIndex(manifest, zipPath) {
  const index = readJSON(PLUGINS_PATH);
  assert(index.apiVersion === 1, "plugins.json apiVersion 必须为 1");
  assert(Array.isArray(index.plugins), "plugins.json 缺少 plugins 数组");
  assert(!Number.isNaN(Date.parse(index.generatedAt || "")), "plugins.json generatedAt 无效");

  const matches = index.plugins.filter((item) => item.pluginId === manifest.pluginId);
  assert(matches.length === 1, "plugins.json 中 " + manifest.pluginId + " 必须恰好出现一次");
  const entry = matches[0];
  const zipName = "stripchat-angellive-plugin-" + manifest.version + ".zip";

  assert(entry.version === manifest.version, "plugins.json 版本未同步");
  assert(entry.sha256 === sha256(readFileSync(zipPath)), "plugins.json sha256 与发布包不一致");
  assert(JSON.stringify(entry.changelog) === JSON.stringify(manifest.changelog), "plugins.json changelog 未与 manifest 同步");
  assert(entry.zipURL === RAW_BASE + "/" + zipName, "plugins.json zipURL 未指向当前版本");
  assert(Array.isArray(entry.zipURLs), "plugins.json zipURLs 缺失");
  assert(entry.zipURLs.indexOf(RAW_BASE + "/" + zipName) >= 0, "plugins.json zipURLs 缺少 raw 地址");
  assert(entry.zipURLs.indexOf("https://ghfast.top/" + RAW_BASE + "/" + zipName) >= 0, "plugins.json zipURLs 缺少 ghfast 地址");

  const icons = iconMetadata();
  for (const field of Object.keys(icons)) {
    assert(entry[field] === icons[field], "plugins.json " + field + " 与 src/assets 不一致");
  }

  if (existsSync(PACKAGE_PATH)) {
    const pkg = readJSON(PACKAGE_PATH);
    assert(pkg.version === manifest.version, "package.json 版本未同步");
  }

  return entry;
}

function build(manifest) {
  const zipName = "stripchat-angellive-plugin-" + manifest.version + ".zip";
  const zipPath = join(ROOT, zipName);
  rmSync(zipPath, { force: true });

  // 在临时目录按固定 mtime 打包，zip 不再携带 checkout 时间。
  const files = expectedFiles();
  const staging = mkdtempSync(join(tmpdir(), "angellive-stripchat-"));
  try {
    for (const name of files) {
      const target = join(staging, name);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(SRC_DIR, name), target);
      utimesSync(target, FIXED_MTIME, FIXED_MTIME);
    }
    run("zip", ["-X", "-D", "-q", zipPath, ...files], {
      cwd: staging,
      stdio: "inherit",
      env: Object.assign({}, process.env, { TZ: "UTC" })
    });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  verifyZip(zipPath, manifest);

  const index = readJSON(PLUGINS_PATH);
  const entry = index.plugins.find((item) => item.pluginId === manifest.pluginId);
  assert(entry, "plugins.json 中找不到 " + manifest.pluginId);

  Object.assign(entry, iconMetadata(), {
    version: manifest.version,
    sha256: sha256(readFileSync(zipPath)),
    changelog: manifest.changelog,
    zipURL: RAW_BASE + "/" + zipName,
    zipURLs: [
      "https://ghfast.top/" + RAW_BASE + "/" + zipName,
      RAW_BASE + "/" + zipName
    ]
  });
  index.generatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  writeJSON(PLUGINS_PATH, index);

  if (existsSync(PACKAGE_PATH)) {
    const pkg = readJSON(PACKAGE_PATH);
    pkg.version = manifest.version;
    writeJSON(PACKAGE_PATH, pkg);
  }

  verifyZip(zipPath, manifest);
  verifyIndex(manifest, zipPath);
  console.log("构建完成: " + zipName);
  console.log("sha256: " + entry.sha256);
  console.log("大小: " + statSync(zipPath).size + " bytes");
}

const manifest = validateManifest();
validatePackageVersion(manifest);
const zipPath = join(ROOT, "stripchat-angellive-plugin-" + manifest.version + ".zip");

if (CHECK_ONLY) {
  verifyZip(zipPath, manifest);
  const entry = verifyIndex(manifest, zipPath);
  console.log("校验通过: " + entry.version + " " + entry.sha256);
} else {
  build(manifest);
}
