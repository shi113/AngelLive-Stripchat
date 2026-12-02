import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const API = "https://stripchat.com/api/front";
const PROXY = "https://liveparse.carsonn.works/stripchatparse";
const CAM_URL = API + "/v2/models/42/cam";

function ok(data) {
  return { status: 200, bodyText: JSON.stringify(data) };
}

function httpStatus(status) {
  return { status, bodyText: "" };
}

function futureExp() {
  return Math.floor(Date.now() / 1000) + 3600;
}

function signedPlaylist(qn) {
  return PROXY + "/playlist?room=alice&qn=" + qn + "&exp=" + futureExp() + "&sig=sig" + qn;
}

function playlistBody() {
  return "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg.ts\n";
}

function load(handler) {
  const requests = [];
  const Host = {
    http: {
      request: async (options) => {
        requests.push(options);
        return handler(options);
      }
    },
    raise(code, message) {
      const error = new Error(message);
      error.code = code;
      throw error;
    }
  };
  const context = vm.createContext({ Host, console });
  vm.runInContext(source, context, { filename: "index.js" });
  return { plugin: context.LiveParsePlugin, requests };
}

function camData(overrides = {}) {
  const user = overrides.user || {};
  const cam = overrides.cam || {};
  return {
    user: Object.assign({
      id: 42,
      username: "alice",
      status: "public",
      isLive: true,
      avatarUrl: "https://img.example/avatar.jpg"
    }, user),
    cam: Object.assign({
      streamName: "alice",
      topic: "Alice live",
      viewersCount: 123
    }, cam)
  };
}

function proxyHandler(qualities) {
  return (options) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") return ok({ qualitys: qualities });
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: playlistBody() };
    }
    throw new Error("unexpected request: " + options.url);
  };
}

test("getCategories exposes the expected category tree", async () => {
  const { plugin } = load(() => ok({}));
  const categories = await plugin.getCategories();
  assert.equal(categories.length, 1);
  assert.equal(categories[0].id, "girls");
  assert.equal(Array.from(categories[0].subList, (item) => item.id).join(","), "girls,couples,men,trans");
});

test("getRooms normalizes rooms, fixes protocol-relative assets, and dedupes", async () => {
  const models = [
    {
      id: 1,
      username: "alice",
      topic: "Alice",
      previewUrlThumbSmall: "//img.example/alice.jpg",
      isOnline: "1",
      viewersCount: 0
    },
    { id: 1, username: "alice" },
    {
      user: { id: 2, username: "bob", status: "GroupShow", avatarUrl: "//img.example/bob.jpg" },
      topic: "Bob",
      isOnline: false
    },
    { id: 3, username: "carol", status: "private", isOnline: true },
    { id: 4, username: "dave", previewUrl: "data:image/png;base64,AAAA", status: "PUBLIC" }
  ];
  const { plugin, requests } = load((options) => {
    if (options.url.indexOf(API + "/models?") === 0) return ok({ models });
    throw new Error("unexpected request: " + options.url);
  });

  const rooms = await plugin.getRooms({ page: 2, id: "couples" });

  assert.equal(rooms.length, 4);
  assert.equal(rooms[0].roomCover, "https://img.example/alice.jpg");
  assert.equal(rooms[0].liveState, "1");
  assert.equal(rooms[0].liveWatchedCount, "0");
  assert.equal(rooms[0].roomId, "1");

  assert.equal(rooms[1].userHeadImg, "https://img.example/bob.jpg");
  assert.equal(rooms[1].liveState, "1");

  assert.equal(rooms[2].liveState, "0");

  assert.equal(rooms[3].roomCover, "data:image/png;base64,AAAA");
  assert.equal(rooms[3].liveState, "1");

  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /offset=40/);
  assert.match(requests[0].url, /primaryTag=couples/);
});

test("getRooms sanitizes invalid page values before building the offset", async () => {
  const { plugin, requests } = load((options) => {
    if (options.url.indexOf(API + "/models?") === 0) {
      return ok({ models: [{ id: 1, username: "alice" }] });
    }
    throw new Error("unexpected request: " + options.url);
  });

  await plugin.getRooms({ page: "abc" });
  await plugin.getRooms({ page: -3 });

  assert.match(requests[0].url, /offset=0&/);
  assert.match(requests[1].url, /offset=0&/);
});

test("getRooms falls back to the v2 endpoint and accepts nested data arrays", async () => {
  const { plugin, requests } = load((options) => {
    if (options.url.indexOf(API + "/models?") === 0) return httpStatus(500);
    if (options.url.indexOf(API + "/v2/models?") === 0) {
      return ok({ data: [{ id: 5, username: "eve", isOnline: true }] });
    }
    throw new Error("unexpected request: " + options.url);
  });

  const rooms = await plugin.getRooms({ page: 1 });

  assert.equal(rooms.length, 1);
  assert.equal(rooms[0].userName, "eve");
  assert.equal(requests.length, 2);
  assert.match(requests[1].url, /device=desktop/);
});

test("getRoomDetail resolves a username and normalizes the cam payload", async () => {
  const { plugin, requests } = load((options) => {
    if (options.url === API + "/users/user-ids/alice") return ok(42);
    if (options.url === CAM_URL) {
      return ok(camData({
        user: { status: "private", isLive: false },
        cam: { snapshotUrl: "//img.example/snapshot.jpg" }
      }));
    }
    throw new Error("unexpected request: " + options.url);
  });

  const room = await plugin.getRoomDetail({ userName: "alice" });

  assert.equal(room.userId, "42");
  assert.equal(room.roomId, "42");
  assert.equal(room.userName, "alice");
  assert.equal(room.roomTitle, "Alice live");
  assert.equal(room.roomCover, "https://img.example/snapshot.jpg");
  assert.equal(room.liveState, "0");
  assert.equal(requests.length, 2);
});

test("getPlayback prefers signed proxy qualities, dedupes by qn, and drops invalid URLs", async () => {
  const qualities = [
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p duplicate", qn: 720, url: signedPlaylist(721) },
    { title: "expired", qn: 480, url: PROXY + "/playlist?room=alice&exp=1&sig=x" },
    { title: "foreign host", qn: 360, url: "https://evil.example/playlist?exp=" + futureExp() + "&sig=x" },
    { title: "unsigned", qn: 240, url: PROXY + "/playlist?room=alice&exp=" + futureExp() }
  ];
  const { plugin, requests } = load(proxyHandler(qualities));

  const groups = await plugin.getPlayback({ roomId: "42" });

  assert.equal(groups.length, 1);
  assert.equal(groups[0].cdn, "proxy");
  assert.equal(groups[0].qualitys.length, 3);
  assert.equal(Array.from(groups[0].qualitys, (q) => q.qn).join(","), "10000,1080,720");
  assert.equal(groups[0].qualitys[0].url, signedPlaylist(1080));
  assert.equal(groups[0].qualitys[0].requestContext.source, "proxy");
  assert.equal(groups[0].qualitys[1].requestContext.tier, "qn:1080");
  assert.equal(groups[0].qualitys[2].title, "720p");
  // 最高档可达时只探测一次，不额外请求低档清单。
  assert.equal(requests.length, 3);
});

test("getPlayback accepts the qualities alias returned by the proxy", async () => {
  const { plugin } = load((options) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") {
      return ok({ qualities: [{ title: "480p", qn: 480, url: signedPlaylist(480) }] });
    }
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: playlistBody() };
    }
    throw new Error("unexpected request: " + options.url);
  });

  const groups = await plugin.getPlayback({ roomId: "42" });

  assert.equal(groups[0].cdn, "proxy");
  assert.equal(groups[0].qualitys.length, 2);
  assert.equal(groups[0].qualitys[1].qn, 480);
});

test("getPlayback falls back to direct HLS and parses a BOM-prefixed master", async () => {
  const master = [
    "\uFEFF#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,NAME=\"1080p\"",
    "chunks/1080.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720",
    "//edge-hls.doppiocdn.com/hls/alice/720.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,NAME=\"360p\"",
    "https://edge-hls.doppiocdn.com/hls/alice/360.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720",
    "//edge-hls.doppiocdn.com/hls/alice/720.m3u8"
  ].join("\n");

  const { plugin } = load((options) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") return httpStatus(500);
    if (options.url === "https://edge-hls.doppiocdn.org/hls/alice/master/alice_auto.m3u8") {
      return { status: 200, bodyText: master };
    }
    if (options.url.indexOf("https://edge-hls.") === 0) return httpStatus(404);
    throw new Error("unexpected request: " + options.url);
  });

  const groups = await plugin.getPlayback({ roomId: "42" });

  assert.equal(groups.length, 1);
  assert.equal(groups[0].cdn, "doppiocdn");
  assert.equal(Array.from(groups[0].qualitys, (q) => q.qn).join(","), "10000,1080,720,360");
  assert.equal(groups[0].qualitys[0].url, "https://edge-hls.doppiocdn.org/hls/alice/master/alice_auto.m3u8");
  assert.equal(groups[0].qualitys[1].url, "https://edge-hls.doppiocdn.org/hls/alice/master/chunks/1080.m3u8");
  assert.equal(groups[0].qualitys[2].url, "https://edge-hls.doppiocdn.com/hls/alice/720.m3u8");
  assert.equal(groups[0].qualitys[3].title, "360p");
});

test("getPlayback skips an unreachable top proxy tier and picks the next reachable quality", async () => {
  const top = signedPlaylist(1080);
  const middle = signedPlaylist(720);
  const low = signedPlaylist(480);
  const { plugin, requests } = load((options) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") {
      return ok({
        qualitys: [
          { title: "1080p", qn: 1080, url: top },
          { title: "720p", qn: 720, url: middle },
          { title: "480p", qn: 480, url: low }
        ]
      });
    }
    if (options.url === top) return { status: 200, bodyText: "#EXTM3U\n" };
    if (options.url === middle || options.url === low) {
      return { status: 200, bodyText: playlistBody() };
    }
    throw new Error("unexpected request: " + options.url);
  });

  const groups = await plugin.getPlayback({ roomId: "42" });

  assert.equal(groups[0].cdn, "proxy");
  assert.equal(groups[0].qualitys[0].url, middle);
  assert.equal(Array.from(groups[0].qualitys, (q) => q.qn).join(","), "10000,720,480");
  const topProbe = requests.find((request) => request.url === top);
  assert.ok(topProbe);
  assert.equal(topProbe.timeoutMs, 2500);
});

test("getPlayback falls back to direct HLS when every proxy playlist is unreachable", async () => {
  const proxyUrl = signedPlaylist(1080);
  const master = [
    "#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,NAME=\"720p\"",
    "720.m3u8"
  ].join("\n");
  const { plugin, requests } = load((options) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") {
      return ok({ qualitys: [{ title: "1080p", qn: 1080, url: proxyUrl }] });
    }
    if (options.url === proxyUrl) return httpStatus(503);
    if (options.url === "https://edge-hls.doppiocdn.org/hls/alice/master/alice_auto.m3u8") {
      return { status: 200, bodyText: master };
    }
    if (options.url.indexOf("https://edge-hls.") === 0) return httpStatus(404);
    throw new Error("unexpected request: " + options.url);
  });

  const groups = await plugin.getPlayback({ roomId: "42" });

  assert.equal(groups[0].cdn, "doppiocdn");
  assert.equal(groups[0].qualitys[0].url, "https://edge-hls.doppiocdn.org/hls/alice/master/alice_auto.m3u8");
  assert.equal(groups[0].qualitys[1].qn, 720);
  assert.equal(requests.filter((request) => request.url.indexOf("https://edge-hls.") === 0).length, 6);
});

test("getPlayback starts proxy qualities before cam finishes when a username hint is present", async () => {
  let camResolved = false;
  let qualitiesSawCamResolved = null;
  const { plugin } = load(async (options) => {
    if (options.url === CAM_URL) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      camResolved = true;
      return ok(camData());
    }
    if (options.url === PROXY + "/qualities?room=alice") {
      qualitiesSawCamResolved = camResolved;
      return ok({ qualitys: [{ title: "720p", qn: 720, url: signedPlaylist(720) }] });
    }
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: playlistBody() };
    }
    throw new Error("unexpected request: " + options.url);
  });

  await plugin.getPlayback({ roomId: "42", userName: "alice" });

  assert.equal(qualitiesSawCamResolved, false);
});

test("refreshPlayback skips an unreachable preferred tier and returns a reachable fallback", async () => {
  const top = signedPlaylist(1080);
  const preferred = signedPlaylist(720);
  const low = signedPlaylist(480);
  const { plugin } = load((options) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") {
      return ok({
        qualitys: [
          { title: "1080p", qn: 1080, url: top },
          { title: "720p", qn: 720, url: preferred },
          { title: "480p", qn: 480, url: low }
        ]
      });
    }
    if (options.url === preferred) return httpStatus(503);
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: playlistBody() };
    }
    throw new Error("unexpected request: " + options.url);
  });

  const groups = await plugin.getPlayback({ roomId: "42" });
  const selected = groups[0].qualitys.find((q) => q.qn === 720);
  assert.ok(selected);

  const refreshed = await plugin.refreshPlayback({ quality: selected });
  assert.notEqual(refreshed.url, preferred);
  assert.equal(refreshed.url, top);
});

test("refreshPlayback keeps the originally selected tier and falls back to qn", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  const { plugin } = load(proxyHandler(qualities));

  const groups = await plugin.getPlayback({ roomId: "42" });
  const selected = groups[0].qualitys.find((q) => q.qn === 720);
  assert.ok(selected);

  const refreshed = await plugin.refreshPlayback({ quality: selected });
  assert.equal(refreshed.qn, 720);
  assert.equal(refreshed.requestContext.source, "proxy");
  assert.equal(refreshed.requestContext.tier, "qn:720");

  const withoutContext = Object.assign({}, selected, { requestContext: undefined });
  const byQn = await plugin.refreshPlayback({ quality: withoutContext });
  assert.equal(byQn.qn, 720);

  const unknown = await plugin.refreshPlayback({ quality: { roomId: "42", qn: 9999 } });
  assert.equal(unknown.qn, 10000);
});

test("concurrent playback requests for the same room share one fetch", async () => {
  const { plugin, requests } = load(async (options) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return proxyHandler([
      { title: "720p", qn: 720, url: signedPlaylist(720) }
    ])(options);
  });

  const [first, second] = await Promise.all([
    plugin.getPlayback({ roomId: "42" }),
    plugin.getPlayback({ roomId: "42" })
  ]);

  assert.equal(first[0].qualitys[0].url, second[0].qualitys[0].url);
  assert.equal(requests.length, 3);

  await plugin.getPlayback({ roomId: "42" });
  assert.equal(requests.length, 6);
});

test("playback rejects non-public rooms and missing identifiers", async () => {
  const privateHost = load((options) => {
    if (options.url === CAM_URL) {
      return ok(camData({ user: { status: "Private", isLive: true } }));
    }
    throw new Error("unexpected request: " + options.url);
  });
  await assert.rejects(privateHost.plugin.getPlayback({ roomId: "42" }), (error) => {
    assert.equal(error.code, "UPSTREAM");
    assert.match(error.message, /不在公开直播/);
    return true;
  });

  const missing = load(() => ok({}));
  await assert.rejects(missing.plugin.getPlayback({}), (error) => {
    assert.equal(error.code, "UPSTREAM");
    return true;
  });
});

test("API failures and malformed JSON produce readable errors", async () => {
  const failing = load((options) => {
    assert.ok(options.url.indexOf(API) === 0);
    return httpStatus(503);
  });
  await assert.rejects(failing.plugin.getRooms({ page: 1 }), /HTTP 503/);

  const malformed = load((options) => {
    assert.ok(options.url.indexOf(API) === 0);
    return { status: 200, bodyText: "not-json" };
  });
  await assert.rejects(malformed.plugin.getRooms({ page: 1 }), /格式无法识别/);
});

test("manifest.json exposes the plugin contract used by the host", () => {
  const manifest = JSON.parse(readFileSync(new URL("../src/manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.apiVersion, 1);
  assert.equal(manifest.pluginId, "community.stripchat");
  assert.equal(manifest.entry, "index.js");
  assert.equal(manifest.displayName, "Stripchat");
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(Array.isArray(manifest.changelog) && manifest.changelog.length > 0);
  assert.ok(manifest.liveTypes.indexOf("stripchat") >= 0);
});
