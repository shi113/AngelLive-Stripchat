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

const FUTURE_EXP = Math.floor(Date.now() / 1000) + 3600;

function futureExp() {
  return FUTURE_EXP;
}

function signedPlaylist(qn) {
  return PROXY + "/playlist?room=alice&qn=" + qn + "&exp=" + futureExp() + "&sig=sig" + qn;
}

function playlistBody(segmentName = "seg.ts") {
  return "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\n" + segmentName + "\n";
}

function segmentSample(bytes = 32768) {
  return { status: 206, bodyBase64: Buffer.alloc(bytes, 1).toString("base64") };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function load(handler) {
  const requests = [];
  const clock = {
    now: Date.now(),
    advance(ms) {
      this.now += ms;
    }
  };
  const Host = {
    http: {
      request: async (options) => {
        requests.push(options);
        return handler(options, clock);
      }
    },
    raise(code, message) {
      const error = new Error(message);
      error.code = code;
      throw error;
    }
  };
  const context = vm.createContext({ Host, console, Date: { now: () => clock.now } });
  vm.runInContext(source, context, { filename: "index.js" });
  return { plugin: context.LiveParsePlugin, requests, clock };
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
  return (options, clock) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") return ok({ qualitys: qualities });
    if (options.url === PROXY + "/seg.ts") {
      clock.advance(10);
      return segmentSample();
    }
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: playlistBody() };
    }
    throw new Error("unexpected request: " + options.url);
  };
}

function measuredHandler(qualities, behavior = {}) {
  return (options, clock) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") return ok({ qualitys: qualities });
    if (options.url === PROXY + "/seg.ts") {
      return behavior.segment(clock);
    }
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      if (behavior.playlistDelayMs) clock.advance(behavior.playlistDelayMs);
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
  // 未开播/非公开房间不预热代理清晰度。
  assert.equal(requests.length, 2);
});

test("getPlayback prefers signed proxy qualities, dedupes by qn, and starts at the top tier", async () => {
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
  // 清单 TTFB 正常时不再封顶 720p，自动档直接使用可达的最高档。
  assert.equal(groups[0].qualitys[0].url, signedPlaylist(1080));
  assert.equal(groups[0].qualitys[0].requestContext.source, "proxy");
  assert.equal(groups[0].qualitys[1].requestContext.tier, "qn:1080");
  assert.equal(groups[0].qualitys[2].title, "720p");
  // 最高档可达时只探测一次清单，随后用首片测速（共 4 个请求）。
  assert.equal(requests.length, 4);
});

test("getPlayback keeps 1080p when the measured throughput is high", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  const { plugin, clock, requests } = load(measuredHandler(qualities, {
    segment: (fakeClock) => {
      fakeClock.advance(10);
      return segmentSample();
    }
  }));

  const first = await plugin.getPlayback({ roomId: "42" });
  // 快网首播：清单 TTFB 正常时直接给 1080p，同时后台测 1080p 分片。
  assert.equal(first[0].qualitys[0].url, signedPlaylist(1080));
  assert.equal(Array.from(first[0].qualitys, (q) => q.qn).join(","), "10000,1080,720,480");
  await flush();

  const segment = requests.find((request) => request.url === PROXY + "/seg.ts");
  assert.ok(segment);
  assert.equal(segment.headers.Range, "bytes=0-32767");
  assert.equal(segment.timeoutMs, 1200);
  assert.equal(segment.successCacheTTLms, 0);

  // 实测吞吐足够高，缓存过期后自动档仍保持 1080p。
  clock.advance(21000);
  const second = await plugin.getPlayback({ roomId: "42" });
  assert.equal(second[0].qualitys[0].url, signedPlaylist(1080));
  assert.equal(requests.filter((request) => request.url === PROXY + "/seg.ts").length, 1);
});

test("getPlayback applies a measured 720p downgrade after the fast first resolve", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  // 32KB / 50ms ≈ 5.2Mbps，预留 25% 余量后不足以支撑 1080p 的估算码率。
  const { plugin, clock, requests } = load(measuredHandler(qualities, {
    segment: (fakeClock) => {
      fakeClock.advance(50);
      return segmentSample();
    }
  }));

  const first = await plugin.getPlayback({ roomId: "42" });
  // 首次列表/详情没有预热数据，快清单直接先给 1080p，不阻塞测速。
  assert.equal(first[0].qualitys[0].url, signedPlaylist(1080));
  await flush();

  // 播放结果缓存过期后重新解析，但测速结果仍在缓存内，直接降到 720p。
  clock.advance(21000);
  const second = await plugin.getPlayback({ roomId: "42" });

  assert.equal(second[0].qualitys[0].url, signedPlaylist(720));
  assert.equal(second[0].qualitys[0].requestContext.tier, "auto");
  // 自动档降为 720p，但已确认可达的 1080p 仍保留给用户手动选择。
  assert.equal(Array.from(second[0].qualitys, (q) => q.qn).join(","), "10000,1080,720,480");
  assert.equal(second[0].qualitys[2].requestContext.tier, "qn:720");
  // 首次 4 个请求（含后台测速）；缓存过期后重新请求清晰度和清单，测速不再重复。
  assert.equal(requests.length, 6);
  assert.equal(requests.filter((request) => request.url === PROXY + "/seg.ts").length, 1);
});

test("getPlayback treats ~6.7Mbps as enough for 1080p with the 0.75 safety margin", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  // 32KB / 39ms ≈ 6.7Mbps；0.75 安全系数后约 5.0Mbps，刚好覆盖 1080p 估算码率。
  const { plugin, clock } = load(measuredHandler(qualities, {
    segment: (fakeClock) => {
      fakeClock.advance(39);
      return segmentSample();
    }
  }));

  const first = await plugin.getPlayback({ roomId: "42" });
  assert.equal(first[0].qualitys[0].url, signedPlaylist(1080));
  await flush();

  clock.advance(21000);
  const second = await plugin.getPlayback({ roomId: "42" });
  assert.equal(second[0].qualitys[0].url, signedPlaylist(1080));
});

test("getPlayback applies the lowest tier when the cached measurement is poor", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  // 32KB / 200ms ≈ 1.3Mbps，低于任何档位的估算码率，退回最低档。
  const { plugin, clock } = load(measuredHandler(qualities, {
    segment: (fakeClock) => {
      fakeClock.advance(200);
      return segmentSample();
    }
  }));

  const first = await plugin.getPlayback({ roomId: "42" });
  assert.equal(first[0].qualitys[0].url, signedPlaylist(1080));
  await flush();

  clock.advance(21000);
  const second = await plugin.getPlayback({ roomId: "42" });

  assert.equal(second[0].qualitys[0].url, signedPlaylist(480));
  assert.equal(Array.from(second[0].qualitys, (q) => q.qn).join(","), "10000,1080,720,480");
});

test("getPlayback chooses a conservative tier without measuring when the playlist is slow", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  const { plugin, requests } = load(measuredHandler(qualities, {
    playlistDelayMs: 1100,
    segment: () => {
      throw new Error("segment probe should be skipped");
    }
  }));

  const groups = await plugin.getPlayback({ roomId: "42" });

  assert.equal(groups[0].qualitys[0].url, signedPlaylist(480));
  assert.equal(requests.some((request) => request.url === PROXY + "/seg.ts"), false);
  assert.equal(requests.length, 3);
});

test("getPlayback keeps the top tier when the segment probe fails fast", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) }
  ];
  const { plugin, clock } = load(measuredHandler(qualities, {
    segment: () => httpStatus(403)
  }));

  const first = await plugin.getPlayback({ roomId: "42" });
  // 快速失败可能只是 Range 不受支持，不能据此误判为慢网；保持最高档。
  assert.equal(first[0].qualitys[0].url, signedPlaylist(1080));
  await flush();

  clock.advance(21000);
  const second = await plugin.getPlayback({ roomId: "42" });
  assert.equal(second[0].qualitys[0].url, signedPlaylist(1080));
});

test("getPlayback treats a cached near-timeout measurement as a slow network", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  const { plugin, clock } = load(measuredHandler(qualities, {
    segment: (fakeClock) => {
      fakeClock.advance(1000);
      return httpStatus(403);
    }
  }));

  const first = await plugin.getPlayback({ roomId: "42" });
  assert.equal(first[0].qualitys[0].url, signedPlaylist(1080));
  await flush();

  clock.advance(21000);
  const second = await plugin.getPlayback({ roomId: "42" });

  assert.equal(second[0].qualitys[0].url, signedPlaylist(480));
});

test("getPlayback skips the segment probe for tiers below 720p", async () => {
  const qualities = [
    { title: "480p", qn: 480, url: signedPlaylist(480) },
    { title: "360p", qn: 360, url: signedPlaylist(360) }
  ];
  const { plugin, requests } = load(measuredHandler(qualities, {
    segment: () => {
      throw new Error("segment probe should be skipped");
    }
  }));

  const groups = await plugin.getPlayback({ roomId: "42" });

  assert.equal(groups[0].qualitys[0].url, signedPlaylist(480));
  assert.equal(Array.from(groups[0].qualitys, (q) => q.qn).join(","), "10000,480,360");
  assert.equal(requests.some((request) => request.url === PROXY + "/seg.ts"), false);
  assert.equal(requests.length, 3);
});

test("getPlayback returns before the background segment probe completes", async () => {
  let releaseSegment = null;
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) }
  ];
  const { plugin } = load((options) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") return ok({ qualitys: qualities });
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: playlistBody() };
    }
    if (options.url === PROXY + "/seg.ts") {
      return new Promise((resolve) => {
        releaseSegment = () => resolve(segmentSample());
      });
    }
    throw new Error("unexpected request: " + options.url);
  });

  const groups = await plugin.getPlayback({ roomId: "42" });

  assert.equal(groups[0].qualitys[0].url, signedPlaylist(1080));
  assert.equal(typeof releaseSegment, "function");
  releaseSegment();
  await flush();
});

test("getPlayback reuses the short-lived result and returns a defensive copy", async () => {
  const qualities = [
    { title: "720p", qn: 720, url: signedPlaylist(720) }
  ];
  const { plugin, requests } = load(proxyHandler(qualities));

  const first = await plugin.getPlayback({ roomId: "42" });
  await flush();
  const requestCount = requests.length;

  const second = await plugin.getPlayback({ roomId: "42" });
  assert.equal(requests.length, requestCount);
  assert.equal(second[0].qualitys[0].url, first[0].qualitys[0].url);

  second[0].qualitys[0].url = "https://mutated.example/playlist.m3u8";
  const third = await plugin.getPlayback({ roomId: "42" });
  assert.equal(third[0].qualitys[0].url, first[0].qualitys[0].url);

  // 房间 ID 与用户名共享同一份缓存，换一种标识重进也不再请求。
  const byName = await plugin.getPlayback({ userName: "alice" });
  assert.equal(requests.length, requestCount);
  assert.equal(byName[0].qualitys[0].url, first[0].qualitys[0].url);
});

test("refreshPlayback returns the cached address without network inside the fast window", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) }
  ];
  const { plugin, requests } = load(proxyHandler(qualities));

  const groups = await plugin.getPlayback({ roomId: "42" });
  const selected = groups[0].qualitys.find((q) => q.qn === 720);
  assert.ok(selected);
  await flush();
  const requestCount = requests.length;

  const refreshed = await plugin.refreshPlayback({ quality: selected });

  assert.equal(refreshed.qn, 720);
  assert.equal(refreshed.url, selected.url);
  assert.equal(requests.length, requestCount);
});

test("getPlayback starts qualities from the cached room name before cam finishes", async () => {
  let camCalls = 0;
  let camResolved = false;
  let qualitiesSawCamResolved = null;
  const { plugin, clock } = load(async (options) => {
    if (options.url === CAM_URL) {
      camCalls++;
      if (camCalls > 1) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        camResolved = true;
      }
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

  await plugin.getRoomDetail({ roomId: "42" });
  // 让 cam 缓存过期，但保留房间 ID -> 用户名的长缓存。
  clock.advance(31000);
  camResolved = false;

  await plugin.getPlayback({ roomId: "42" });

  assert.equal(qualitiesSawCamResolved, false);
});

test("getRooms caches room names so playback can start qualities before cam", async () => {
  let camResolved = false;
  let qualitiesSawCamResolved = null;
  const { plugin } = load(async (options) => {
    if (options.url.indexOf(API + "/models?") === 0) {
      return ok({ models: [{ id: 42, username: "alice", isOnline: true, topic: "Alice" }] });
    }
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

  await plugin.getRooms({ page: 1 });

  await plugin.getPlayback({ roomId: "42" });

  assert.equal(qualitiesSawCamResolved, false);
});

test("getPlayback caps playlist probes by the total time budget", async () => {
  const { plugin, clock, requests } = load((options) => {
    if (options.url === CAM_URL) {
      clock.advance(4000);
      return ok(camData());
    }
    if (options.url === PROXY + "/qualities?room=alice") {
      return ok({ qualitys: [{ title: "1080p", qn: 1080, url: signedPlaylist(1080) }] });
    }
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: playlistBody() };
    }
    if (options.url === PROXY + "/seg.ts") return segmentSample();
    throw new Error("unexpected request: " + options.url);
  });

  await plugin.getPlayback({ roomId: "42" });

  const probe = requests.find((request) => request.url === signedPlaylist(1080));
  assert.ok(probe);
  assert.ok(probe.timeoutMs > 0);
  assert.ok(probe.timeoutMs <= 1000);
});

test("getPlayback returns the top proxy candidate when the total budget is exhausted", async () => {
  const top = signedPlaylist(1080);
  const { plugin } = load((options, clock) => {
    if (options.url === CAM_URL) {
      clock.advance(4900);
      return ok(camData());
    }
    if (options.url === PROXY + "/qualities?room=alice") {
      return ok({ qualitys: [{ title: "1080p", qn: 1080, url: top }] });
    }
    if (options.url === top) {
      clock.advance(200);
      throw new Error("probe timeout");
    }
    throw new Error("unexpected request: " + options.url);
  });

  const groups = await plugin.getPlayback({ roomId: "42" });

  assert.equal(groups[0].cdn, "proxy");
  assert.equal(groups[0].qualitys[0].url, top);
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
  const { plugin, clock } = load((options) => {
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

  // 超过 5 秒快速刷新窗口后走可达性校验；播放结果缓存仍可复用。
  clock.advance(6000);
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

test("concurrent playback requests share one fetch and the next call hits the cache", async () => {
  const { plugin, requests } = load(async (options, clock) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return proxyHandler([
      { title: "720p", qn: 720, url: signedPlaylist(720) }
    ])(options, clock);
  });

  const [first, second] = await Promise.all([
    plugin.getPlayback({ roomId: "42" }),
    plugin.getPlayback({ roomId: "42" })
  ]);

  assert.equal(first[0].qualitys[0].url, second[0].qualitys[0].url);
  // cam、清晰度、清单探测各一次，另有一次后台测速请求。
  assert.equal(requests.length, 4);
  assert.equal(requests.filter((request) => request.url === CAM_URL).length, 1);
  assert.equal(requests.filter((request) => request.url === PROXY + "/qualities?room=alice").length, 1);

  // 20 秒结果缓存内重进同一房间，不再发起任何请求。
  await plugin.getPlayback({ roomId: "42" });
  assert.equal(requests.length, 4);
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

test("getPlayback returns the proxy address without waiting for a stalled cam", async () => {
  let releaseCam = null;
  const camGate = new Promise((resolve) => { releaseCam = resolve; });
  const { plugin, requests } = load(async (options) => {
    if (options.url === CAM_URL) {
      await camGate;
      return ok(camData());
    }
    if (options.url === PROXY + "/qualities?room=alice") {
      return ok({ qualitys: [{ title: "720p", qn: 720, url: signedPlaylist(720) }] });
    }
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: playlistBody() };
    }
    throw new Error("unexpected request: " + options.url);
  });

  try {
    const groups = await Promise.race([
      plugin.getPlayback({ roomId: "42", userName: "alice" }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("playback waited for cam")), 80))
    ]);
    assert.equal(groups[0].cdn, "proxy");
    assert.equal(groups[0].qualitys[0].url, signedPlaylist(720));
    assert.ok(requests.some((request) => request.url === CAM_URL));
  } finally {
    releaseCam();
    await flush();
  }
});

test("background measurement applies to cached playback results before cache expiry", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  const { plugin, clock, requests } = load(measuredHandler(qualities, {
    segment: (fakeClock) => {
      fakeClock.advance(200);
      return segmentSample();
    }
  }));

  const first = await plugin.getPlayback({ roomId: "42" });
  assert.equal(first[0].qualitys[0].url, signedPlaylist(1080));
  await flush();
  const requestCount = requests.length;

  // 仍在 20 秒播放缓存内，但后台测速已完成：直接复用缓存并按测速结果降档。
  clock.advance(2000);
  const second = await plugin.getPlayback({ roomId: "42" });
  assert.equal(second[0].qualitys[0].url, signedPlaylist(480));
  assert.equal(requests.length, requestCount);
});

test("getPlayback picks the first successful alternative by TTFB", async () => {
  const top = signedPlaylist(1080);
  const slow = signedPlaylist(720);
  const fast = signedPlaylist(480);
  const { plugin } = load((options) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") {
      return ok({
        qualitys: [
          { title: "1080p", qn: 1080, url: top },
          { title: "720p", qn: 720, url: slow },
          { title: "480p", qn: 480, url: fast }
        ]
      });
    }
    if (options.url === top) return httpStatus(503);
    if (options.url === slow) {
      return new Promise((resolve) => {
        setTimeout(() => resolve({ status: 200, bodyText: playlistBody() }), 30);
      });
    }
    if (options.url === fast) {
      return new Promise((resolve) => {
        setTimeout(() => resolve({ status: 200, bodyText: playlistBody() }), 5);
      });
    }
    if (options.url.indexOf("https://edge-hls.") === 0) return httpStatus(404);
    throw new Error("unexpected request: " + options.url);
  });

  const groups = await plugin.getPlayback({ roomId: "42" });
  assert.equal(groups[0].qualitys[0].url, fast);
  await new Promise((resolve) => setTimeout(resolve, 40));
});

test("direct fallback starts before the remaining proxy probes finish", async () => {
  const top = signedPlaylist(1080);
  const slow = signedPlaylist(720);
  const master = [
    "#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,NAME=\"720p\"",
    "720.m3u8"
  ].join("\n");
  const events = [];
  let releaseSlow = null;
  const slowGate = new Promise((resolve) => { releaseSlow = resolve; });

  const { plugin } = load(async (options) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") {
      return ok({
        qualitys: [
          { title: "1080p", qn: 1080, url: top },
          { title: "720p", qn: 720, url: slow }
        ]
      });
    }
    if (options.url === top) return httpStatus(503);
    if (options.url === slow) {
      events.push("slow-start");
      await slowGate;
      events.push("slow-end");
      return httpStatus(503);
    }
    if (options.url === "https://edge-hls.doppiocdn.org/hls/alice/master/alice_auto.m3u8") {
      events.push("direct-ok");
      releaseSlow();
      return { status: 200, bodyText: master };
    }
    if (options.url.indexOf("https://edge-hls.") === 0) {
      events.push("direct-other");
      return httpStatus(404);
    }
    throw new Error("unexpected request: " + options.url);
  });

  const groups = await plugin.getPlayback({ roomId: "42" });
  assert.equal(groups[0].cdn, "doppiocdn");
  assert.ok(events.indexOf("direct-ok") >= 0);
  assert.ok(events.indexOf("direct-ok") < events.indexOf("slow-end"));
});

test("getPlayback falls back to direct HLS when cam times out but the username is known", async () => {
  const master = [
    "#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,NAME=\"720p\"",
    "720.m3u8"
  ].join("\n");
  const { plugin } = load((options) => {
    if (options.url === CAM_URL) return httpStatus(503);
    if (options.url === PROXY + "/qualities?room=alice") return httpStatus(503);
    if (options.url === "https://edge-hls.doppiocdn.org/hls/alice/master/alice_auto.m3u8") {
      return { status: 200, bodyText: master };
    }
    if (options.url.indexOf("https://edge-hls.") === 0) return httpStatus(404);
    throw new Error("unexpected request: " + options.url);
  });

  const groups = await plugin.getPlayback({ roomId: "42", userName: "alice" });
  assert.equal(groups[0].cdn, "doppiocdn");
  assert.equal(groups[0].qualitys[0].url, "https://edge-hls.doppiocdn.org/hls/alice/master/alice_auto.m3u8");
  assert.equal(groups[0].qualitys[1].qn, 720);
});

test("getRooms caches numeric IDs so playback by username skips user-ids", async () => {
  const { plugin, requests } = load((options) => {
    if (options.url.indexOf(API + "/models?") === 0) {
      return ok({ models: [{ id: 42, username: "alice", isOnline: true, topic: "Alice" }] });
    }
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") {
      return ok({ qualitys: [{ title: "720p", qn: 720, url: signedPlaylist(720) }] });
    }
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: playlistBody() };
    }
    throw new Error("unexpected request: " + options.url);
  });

  await plugin.getRooms({ page: 1 });
  const groups = await plugin.getPlayback({ userName: "alice" });

  assert.equal(groups[0].cdn, "proxy");
  assert.equal(requests.some((request) => request.url === API + "/users/user-ids/alice"), false);
  assert.ok(requests.some((request) => request.url === CAM_URL));
});

test("getRoomDetail prewarms throughput so the first playback uses 1080p", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  const { plugin, requests } = load((options, clock) => {
    if (options.url === API + "/users/user-ids/alice") return ok(42);
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") return ok({ qualitys: qualities });
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: playlistBody() };
    }
    if (options.url === PROXY + "/seg.ts") {
      clock.advance(10);
      return segmentSample();
    }
    throw new Error("unexpected request: " + options.url);
  });

  await plugin.getRoomDetail({ userName: "alice" });
  await flush();

  // 用用户名播放也能命中详情页按房间 ID/用户名双键写入的测速结果。
  const groups = await plugin.getPlayback({ userName: "alice" });
  assert.equal(groups[0].cdn, "proxy");
  assert.equal(groups[0].qualitys[0].url, signedPlaylist(1080));
  assert.equal(requests.filter((request) => request.url === PROXY + "/qualities?room=alice").length, 1);
  // 预热测速一次；起播直接复用结果，不再重复拉分片。
  assert.equal(requests.filter((request) => request.url === PROXY + "/seg.ts").length, 1);
  assert.equal(requests.filter((request) => request.url.indexOf(PROXY + "/playlist?") === 0).length, 2);
});

test("getRoomDetail prewarm measurement downgrades the first playback on a weak network", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  const { plugin, requests } = load((options, clock) => {
    if (options.url === API + "/users/user-ids/alice") return ok(42);
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") return ok({ qualitys: qualities });
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: playlistBody() };
    }
    if (options.url === PROXY + "/seg.ts") {
      clock.advance(200);
      return segmentSample();
    }
    throw new Error("unexpected request: " + options.url);
  });

  await plugin.getRoomDetail({ userName: "alice" });
  await flush();

  // 32KB / 200ms ≈ 1.3Mbps：首次起播就按预热结果降到最低档。
  const groups = await plugin.getPlayback({ roomId: "42" });
  assert.equal(groups[0].qualitys[0].url, signedPlaylist(480));
  assert.equal(Array.from(groups[0].qualitys, (q) => q.qn).join(","), "10000,1080,720,480");
  assert.equal(requests.filter((request) => request.url === PROXY + "/seg.ts").length, 1);
});

test("getLiveState reuses the cam detail without triggering playback prewarm", async () => {
  const { plugin, requests } = load((options) => {
    if (options.url === CAM_URL) return ok(camData());
    throw new Error("unexpected request: " + options.url);
  });

  const state = await plugin.getLiveState({ roomId: "42" });
  await flush();

  assert.equal(state.liveState, "1");
  assert.equal(state.room.userName, "alice");
  // 状态轮询只取 cam，不额外拉清晰度/清单/分片。
  assert.equal(requests.length, 1);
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
