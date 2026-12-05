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

function twoSegmentPlaylist() {
  return "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n" +
    "#EXTINF:2.0,\nseg-a.ts\n#EXTINF:2.0,\nseg-b.ts\n";
}

function segmentSample(bytes = 65536) {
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
    raise(code, message, context) {
      const error = new Error(message);
      error.code = code;
      error.context = context || {};
      throw error;
    }
  };
  const context = vm.createContext({ Host, console, Date: { now: () => clock.now } });
  vm.runInContext(source, context, { filename: "index.js" });
  return { plugin: context.LiveParsePlugin, requests, clock };
}

function assertStringMap(value, path) {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), path + " must be an object");
  for (const [key, item] of Object.entries(value)) {
    assert.equal(typeof item, "string", path + "." + key + " must be a string");
  }
}

function assertHostQuality(quality, path) {
  assert.ok(quality && typeof quality === "object", path + " must be an object");
  assert.equal(typeof quality.roomId, "string", path + ".roomId must be a string");
  assert.equal(typeof quality.title, "string", path + ".title must be a string");
  assert.ok(Number.isInteger(quality.qn), path + ".qn must be an Int");
  assert.equal(typeof quality.url, "string", path + ".url must be a string");
  assert.equal(typeof quality.liveCodeType, "string", path + ".liveCodeType must be a string");
  assert.equal(typeof quality.liveType, "string", path + ".liveType must be a string");
  assert.equal(typeof quality.userAgent, "string", path + ".userAgent must be a string");
  assertStringMap(quality.headers, path + ".headers");
  if (quality.requestContext !== undefined) {
    assertStringMap(quality.requestContext, path + ".requestContext");
  }
  if (quality.playbackHints !== undefined) {
    assert.ok(quality.playbackHints && typeof quality.playbackHints === "object", path + ".playbackHints must be an object");
    assert.equal(typeof quality.playbackHints.isLive, "boolean", path + ".playbackHints.isLive must be a boolean");
    for (const [key, item] of Object.entries(quality.playbackHints)) {
      assert.ok(typeof item === "string" || typeof item === "boolean", path + ".playbackHints." + key + " has an unsupported type");
    }
  }
}

function assertLiveQualityModels(groups) {
  assert.ok(Array.isArray(groups), "LiveQualityModel must be an array");
  groups.forEach((group, groupIndex) => {
    const groupPath = "groups[" + groupIndex + "]";
    assert.ok(group && typeof group === "object", groupPath + " must be an object");
    assert.equal(typeof group.cdn, "string", groupPath + ".cdn must be a string");
    assert.equal(typeof group.displayName, "string", groupPath + ".displayName must be a string");
    assert.ok(Array.isArray(group.qualitys) && group.qualitys.length > 0, groupPath + ".qualitys must be a non-empty array");
    if (group.requestContext !== undefined) {
      assertStringMap(group.requestContext, groupPath + ".requestContext");
    }
    group.qualitys.forEach((quality, qualityIndex) => {
      assertHostQuality(quality, groupPath + ".qualitys[" + qualityIndex + "]");
    });
  });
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

test("getPlayback prefers signed proxy qualities, dedupes by qn, and defaults to a safe tier", async () => {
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
  // 没有测速数据时自动档封顶约 720p，1080p 仍保留给用户手动选择。
  assert.equal(groups[0].qualitys[0].url, signedPlaylist(720));
  assert.equal(groups[0].qualitys[0].requestContext.source, "proxy");
  assert.equal(groups[0].qualitys[0].requestContext.tier, "auto");
  assert.equal(groups[0].qualitys[0].requestContext.resolvedQn, "720");
  assert.equal(groups[0].qualitys[1].requestContext.tier, "qn:1080");
  assert.equal(groups[0].qualitys[2].title, "720p");
  // cam、清晰度、最高档清单探测各一次；起播不再追加分片测速。
  assert.equal(requests.length, 3);
  assert.equal(requests.some((request) => request.url.indexOf(PROXY + "/seg") === 0), false);
});

test("getPlayback keeps 1080p when the prewarm throughput is high", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  const { plugin, clock, requests } = load((options, fakeClock) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") return ok({ qualitys: qualities });
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: twoSegmentPlaylist() };
    }
    if (options.url === PROXY + "/seg-a.ts" || options.url === PROXY + "/seg-b.ts") {
      fakeClock.advance(10);
      return segmentSample();
    }
    throw new Error("unexpected request: " + options.url);
  });

  // 详情页预热连续采样两个分片，高速网络下直接确认 1080p。
  await plugin.getRoomDetail({ roomId: "42" });
  await flush();

  const first = await plugin.getPlayback({ roomId: "42" });
  assert.equal(first[0].qualitys[0].url, signedPlaylist(1080));
  assert.equal(first[0].qualitys[0].requestContext.resolvedQn, "1080");
  assert.equal(Array.from(first[0].qualitys, (q) => q.qn).join(","), "10000,1080,720,480");

  const segments = requests.filter((request) => request.url.indexOf(PROXY + "/seg-") === 0);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].headers.Range, "bytes=0-65535");
  assert.equal(segments[0].timeoutMs, 1200);
  assert.equal(segments[0].successCacheTTLms, 0);

  // 播放结果缓存 20 秒过期后重新解析，测速结果仍在缓存内，自动档保持 1080p。
  clock.advance(21000);
  const second = await plugin.getPlayback({ roomId: "42" });
  assert.equal(second[0].qualitys[0].url, signedPlaylist(1080));
  assert.equal(requests.filter((request) => request.url.indexOf(PROXY + "/seg-") === 0).length, 2);
});

test("getPlayback applies a prewarm 720p downgrade before playback starts", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  // 64KB / 87ms ≈ 6.0Mbps，不足以支撑 1080p 的两倍余量，但足够 720p。
  const { plugin, clock, requests } = load((options, fakeClock) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") return ok({ qualitys: qualities });
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: twoSegmentPlaylist() };
    }
    if (options.url === PROXY + "/seg-a.ts" || options.url === PROXY + "/seg-b.ts") {
      fakeClock.advance(87);
      return segmentSample();
    }
    throw new Error("unexpected request: " + options.url);
  });

  await plugin.getRoomDetail({ roomId: "42" });
  await flush();

  // 首次起播直接按预热结果落到 720p，而不是先拉 1080p 再降档。
  const first = await plugin.getPlayback({ roomId: "42" });
  assert.equal(first[0].qualitys[0].url, signedPlaylist(720));
  assert.equal(first[0].qualitys[0].requestContext.tier, "auto");
  assert.equal(first[0].qualitys[0].requestContext.resolvedQn, "720");
  // 自动档降为 720p，但已确认可达的 1080p 仍保留给用户手动选择。
  assert.equal(Array.from(first[0].qualitys, (q) => q.qn).join(","), "10000,1080,720,480");
  assert.equal(first[0].qualitys[2].requestContext.tier, "qn:720");

  // 播放缓存过期后测速结果仍在，自动档保持 720p，不会来回跳档。
  clock.advance(21000);
  const second = await plugin.getPlayback({ roomId: "42" });
  assert.equal(second[0].qualitys[0].url, signedPlaylist(720));
  assert.equal(requests.filter((request) => request.url.indexOf(PROXY + "/seg-") === 0).length, 2);
});

test("getPlayback needs double headroom before trusting 1080p", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  async function firstPlaybackUrlWithSampleMs(sampleMs) {
    const { plugin } = load((options, fakeClock) => {
      if (options.url === CAM_URL) return ok(camData());
      if (options.url === PROXY + "/qualities?room=alice") return ok({ qualitys: qualities });
      if (options.url.indexOf(PROXY + "/playlist?") === 0) {
        return { status: 200, bodyText: twoSegmentPlaylist() };
      }
      if (options.url === PROXY + "/seg-a.ts" || options.url === PROXY + "/seg-b.ts") {
        fakeClock.advance(sampleMs);
        return segmentSample();
      }
      throw new Error("unexpected request: " + options.url);
    });
    await plugin.getRoomDetail({ roomId: "42" });
    await flush();
    const groups = await plugin.getPlayback({ roomId: "42" });
    return groups[0].qualitys[0].url;
  }

  // 64KB / 40ms ≈ 13Mbps：超过 1080p 估算码率的两倍，保留 1080p。
  assert.equal(await firstPlaybackUrlWithSampleMs(40), signedPlaylist(1080));
  // 64KB / 60ms ≈ 8.7Mbps：只够 720p 的 ~1.7 倍余量，自动档降到 720p。
  assert.equal(await firstPlaybackUrlWithSampleMs(60), signedPlaylist(720));
});

test("getPlayback applies the lowest tier when the prewarm measurement is poor", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  // 64KB / 200ms ≈ 2.6Mbps，低于任何档位的估算码率，退回最低档。
  const { plugin } = load((options, clock) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") return ok({ qualitys: qualities });
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: twoSegmentPlaylist() };
    }
    if (options.url === PROXY + "/seg-a.ts" || options.url === PROXY + "/seg-b.ts") {
      clock.advance(200);
      return segmentSample();
    }
    throw new Error("unexpected request: " + options.url);
  });

  await plugin.getRoomDetail({ roomId: "42" });
  await flush();

  const groups = await plugin.getPlayback({ roomId: "42" });
  assert.equal(groups[0].qualitys[0].url, signedPlaylist(480));
  assert.equal(groups[0].qualitys[0].requestContext.resolvedQn, "480");
  assert.equal(Array.from(groups[0].qualitys, (q) => q.qn).join(","), "10000,1080,720,480");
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

test("getPlayback uses the default tier when prewarm cannot measure throughput", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) }
  ];
  const { plugin } = load(measuredHandler(qualities, {
    segment: () => httpStatus(403)
  }));

  await plugin.getRoomDetail({ roomId: "42" });
  await flush();

  // Range 不受支持时测不到吞吐，不能据此误判为慢网；回到无数据的 720p 默认档。
  const groups = await plugin.getPlayback({ roomId: "42" });
  assert.equal(groups[0].qualitys[0].url, signedPlaylist(720));
  assert.equal(groups[0].qualitys[0].requestContext.resolvedQn, "720");
});

test("getPlayback treats a near-timeout prewarm sample as a slow network", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  const { plugin } = load(measuredHandler(qualities, {
    segment: (fakeClock) => {
      fakeClock.advance(1000);
      return httpStatus(403);
    }
  }));

  await plugin.getRoomDetail({ roomId: "42" });
  await flush();

  const groups = await plugin.getPlayback({ roomId: "42" });
  // 采样接近 1.2 秒超时：即使没拿到字节数也按慢网处理，直接给保守档。
  assert.equal(groups[0].qualitys[0].url, signedPlaylist(480));
  assert.equal(groups[0].qualitys[0].requestContext.resolvedQn, "480");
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

test("getPlayback never starts a segment throughput probe while starting playback", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) }
  ];
  const { plugin, requests } = load((options) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") return ok({ qualitys: qualities });
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: playlistBody() };
    }
    throw new Error("unexpected request: " + options.url);
  });

  const groups = await plugin.getPlayback({ roomId: "42" });

  assert.equal(groups[0].qualitys[0].url, signedPlaylist(720));
  // 起播只做 cam、清晰度、最高档清单三个请求；分片探测留给详情页预热，
  // 避免和播放器首缓冲抢带宽。
  assert.equal(requests.length, 3);
  assert.equal(requests.some((request) => request.url.indexOf(PROXY + "/seg") === 0), false);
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

test("refreshPlayback probes the current address before reusing it inside the fast window", async () => {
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
  // 快窗口不再只校验签名：先确认当前清单仍然可达，可达才原样返回。
  assert.equal(requests.length, requestCount + 1);
  assert.equal(requests[requests.length - 1].url, selected.url);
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
  // 档位索引固定：即使 1080p 本次不可达，它仍留在 index 1，恢复时不会跳到 720p。
  assert.equal(Array.from(groups[0].qualitys, (q) => q.qn).join(","), "10000,1080,720,480");
  assert.equal(groups[0].qualitys[1].url, top);
  assert.equal(groups[0].qualitys[2].url, middle);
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
  // 刷新失败恢复优先保持不升档：720p 不可达时退到 480p，而不是跳到 1080p。
  assert.equal(refreshed.url, low);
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
  // cam、清晰度、清单探测各一次；起播不追加后台测速请求。
  assert.equal(requests.length, 3);
  assert.equal(requests.filter((request) => request.url === CAM_URL).length, 1);
  assert.equal(requests.filter((request) => request.url === PROXY + "/qualities?room=alice").length, 1);

  // 20 秒结果缓存内重进同一房间，不再发起任何请求。
  await plugin.getPlayback({ roomId: "42" });
  assert.equal(requests.length, 3);
});

test("playback rejects non-public rooms and missing identifiers", async () => {
  const privateHost = load((options) => {
    if (options.url === CAM_URL) {
      return ok(camData({ user: { status: "Private", isLive: true } }));
    }
    throw new Error("unexpected request: " + options.url);
  });
  await assert.rejects(privateHost.plugin.getPlayback({ roomId: "42" }), (error) => {
    assert.equal(error.code, "AUTH_REQUIRED");
    assert.match(error.message, /私密直播/);
    assert.equal(error.context.stage, "playback");
    return true;
  });

  const missing = load(() => ok({}));
  await assert.rejects(missing.plugin.getPlayback({}), (error) => {
    assert.equal(error.code, "INVALID_ARGS");
    assert.equal(error.context.stage, "playback");
    return true;
  });
});

test("API failures and malformed JSON produce readable errors", async () => {
  const failing = load((options) => {
    assert.ok(options.url.indexOf(API) === 0);
    return httpStatus(503);
  });
  await assert.rejects(failing.plugin.getRooms({ page: 1 }), (error) => {
    assert.match(error.message, /HTTP 503/);
    assert.equal(error.code, "UPSTREAM");
    assert.equal(error.context.stage, "rooms-fallback");
    return true;
  });

  const malformed = load((options) => {
    assert.ok(options.url.indexOf(API) === 0);
    return { status: 200, bodyText: "not-json" };
  });
  await assert.rejects(malformed.plugin.getRooms({ page: 1 }), (error) => {
    assert.match(error.message, /格式无法识别/);
    assert.equal(error.code, "PARSE");
    return true;
  });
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

test("quality memory keeps a measured downgrade after the measurement cache expires", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  const { plugin, clock, requests } = load((options, fakeClock) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") return ok({ qualitys: qualities });
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: twoSegmentPlaylist() };
    }
    if (options.url === PROXY + "/seg-a.ts" || options.url === PROXY + "/seg-b.ts") {
      fakeClock.advance(200);
      return segmentSample();
    }
    throw new Error("unexpected request: " + options.url);
  });

  await plugin.getRoomDetail({ roomId: "42" });
  await flush();

  const first = await plugin.getPlayback({ roomId: "42" });
  assert.equal(first[0].qualitys[0].url, signedPlaylist(480));

  // 90 秒测速缓存过期、20 秒播放缓存过期后，档位记忆仍把自动档保持在 480p。
  clock.advance(95000);
  const second = await plugin.getPlayback({ roomId: "42" });
  assert.equal(second[0].qualitys[0].url, signedPlaylist(480));

  // 超过 5 分钟档位记忆后，没有测速数据时回到 720p 默认档，而不是直接升回 1080p。
  clock.advance(310000);
  const third = await plugin.getPlayback({ roomId: "42" });
  assert.equal(third[0].qualitys[0].url, signedPlaylist(720));
  assert.equal(requests.filter((request) => request.url.indexOf(PROXY + "/seg-") === 0).length, 2);
});

test("throughput sampling uses the worse of two segments", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  const { plugin } = load((options, clock) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") return ok({ qualitys: qualities });
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: twoSegmentPlaylist() };
    }
    if (options.url === PROXY + "/seg-a.ts") {
      clock.advance(10);
      return segmentSample();
    }
    if (options.url === PROXY + "/seg-b.ts") {
      clock.advance(90);
      return segmentSample();
    }
    throw new Error("unexpected request: " + options.url);
  });

  await plugin.getRoomDetail({ roomId: "42" });
  await flush();

  // 首片约 52Mbps、次片约 5.8Mbps：按较差样本选 720p，而不是按突发首片选 1080p。
  const groups = await plugin.getPlayback({ roomId: "42" });
  assert.equal(groups[0].qualitys[0].url, signedPlaylist(720));
});

test("detail prewarm stops probing once playback starts", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  const { plugin, requests } = load((options, clock) => {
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

  await plugin.getPlayback({ roomId: "42" });
  const requestCount = requests.length;

  // 已开始播放时详情页又触发预热：只允许复用清晰度缓存，不能再探测清单/分片。
  await plugin.getRoomDetail({ roomId: "42" });
  await flush();

  assert.equal(requests.length, requestCount);
});

test("refreshPlayback keeps the resolved tier of the auto quality", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  const { plugin, clock } = load(proxyHandler(qualities));

  const groups = await plugin.getPlayback({ roomId: "42" });
  const auto = groups[0].qualitys[0];
  assert.equal(auto.requestContext.resolvedQn, "720");

  clock.advance(6000);
  const refreshed = await plugin.refreshPlayback({ quality: auto });
  // 自动档刷新仍指向 720p 清单，不会因为重新解析回到默认档或升档。
  assert.equal(refreshed.url, signedPlaylist(720));
  assert.equal(refreshed.requestContext.resolvedQn, "720");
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

test("public failures use host error codes and diagnostic context", async () => {
  async function playbackError(handler) {
    const { plugin } = load(handler);
    try {
      await plugin.getPlayback({ roomId: "42" });
    } catch (error) {
      return error;
    }
    assert.fail("getPlayback should fail");
  }

  const rateLimited = await playbackError(() => httpStatus(429));
  assert.equal(rateLimited.code, "RATE_LIMITED");
  assert.equal(rateLimited.context.stage, "cam");
  assert.equal(rateLimited.context.httpStatus, 429);

  const notFound = await playbackError(() => httpStatus(404));
  assert.equal(notFound.code, "NOT_FOUND");

  const empty = await playbackError(() => ({ status: 200, bodyText: "" }));
  assert.equal(empty.code, "INVALID_RESPONSE");

  const network = await playbackError(() => {
    throw new Error("socket closed");
  });
  assert.equal(network.code, "NETWORK");

  const search = load(() => {
    throw new Error("socket closed");
  });
  await assert.rejects(search.plugin.search({ keyword: "alice" }), (error) => {
    assert.equal(error.code, "NETWORK");
    assert.ok(["search", "user-id"].includes(error.context.stage));
    return true;
  });

  const missingDetail = load(() => ok({}));
  await assert.rejects(missingDetail.plugin.getRoomDetail({}), (error) => {
    assert.equal(error.code, "INVALID_ARGS");
    assert.equal(error.context.stage, "room-detail");
    return true;
  });
  await assert.rejects(missingDetail.plugin.getLiveState({}), (error) => {
    assert.equal(error.code, "INVALID_ARGS");
    assert.equal(error.context.stage, "live-state");
    return true;
  });
});

test("getPlayback output decodes as the host's strict LiveQualityModel", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  const proxy = load(proxyHandler(qualities));
  const groups = await proxy.plugin.getPlayback({ roomId: "42" });
  assertLiveQualityModels(groups);

  const refreshed = await proxy.plugin.refreshPlayback({ quality: groups[0].qualitys[0] });
  assertHostQuality(refreshed, "refreshed");

  const master = [
    "#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,NAME=\"720p\"",
    "720.m3u8"
  ].join("\n");
  const direct = load((options) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") return httpStatus(500);
    if (options.url === "https://edge-hls.doppiocdn.org/hls/alice/master/alice_auto.m3u8") {
      return { status: 200, bodyText: master };
    }
    if (options.url.indexOf("https://edge-hls.") === 0) return httpStatus(404);
    throw new Error("unexpected request: " + options.url);
  });
  assertLiveQualityModels(await direct.plugin.getPlayback({ roomId: "42" }));
});

test("concurrent cam lookups by room id and username share one request", async () => {
  let camCalls = 0;
  const { plugin } = load(async (options) => {
    if (options.url === API + "/users/user-ids/alice") return ok({ userId: 42 });
    if (options.url === CAM_URL) {
      camCalls++;
      await new Promise((resolve) => setTimeout(resolve, 20));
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

  const [detail, live] = await Promise.all([
    plugin.getRoomDetail({ roomId: "42" }),
    plugin.getLiveState({ userName: "alice" }),
    plugin.getPlayback({ userName: "alice" })
  ]);

  assert.equal(detail.roomId, "42");
  assert.equal(live.room.liveState, "1");
  assert.equal(camCalls, 1);
});

test("room caches keep 130 rooms and honor LRU recency", async () => {
  const initialRooms = Array.from({ length: 130 }, (_, index) => ({
    id: index + 1,
    username: "u" + (index + 1),
    isOnline: true,
    topic: "Room " + (index + 1)
  }));
  let currentRooms = initialRooms;
  let camMode = "hang";
  let camResolved = false;
  let qualitiesSawCamResolved = null;
  const { plugin, clock } = load((options) => {
    if (options.url.indexOf(API + "/models?") === 0 ||
        options.url.indexOf(API + "/v2/models?") === 0) {
      const offset = Number(new URL(options.url).searchParams.get("offset")) || 0;
      return ok({ models: currentRooms.slice(offset, offset + 40) });
    }
    if (options.url.indexOf(API + "/v2/models/") === 0 && options.url.endsWith("/cam")) {
      if (camMode === "hang") return new Promise(() => {});
      return new Promise((resolve) => setTimeout(() => {
        camResolved = true;
        resolve(ok(camData()));
      }, 20));
    }
    if (options.url === PROXY + "/qualities?room=u3") {
      qualitiesSawCamResolved = camResolved;
      return ok({ qualitys: [{ title: "720p", qn: 720, url: signedPlaylist(720) }] });
    }
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: playlistBody() };
    }
    throw new Error("unexpected request: " + options.url);
  });

  for (let page = 1; page <= 4; page++) await plugin.getRooms({ page });
  // 130 个房间 × ID/用户名两个 alias = 260 条，超过 256 条后只淘汰最旧条目。

  // cam 故意挂起：用户名命中后应直接开始清晰度请求，不等 cam。
  camResolved = false;
  await plugin.getPlayback({ roomId: "3" });
  assert.equal(qualitiesSawCamResolved, false);

  // 让播放/清晰度缓存过期，再写入 40 个新房间制造淘汰压力。
  clock.advance(31000);
  currentRooms = Array.from({ length: 40 }, (_, index) => ({
    id: 201 + index,
    username: "n" + (201 + index),
    isOnline: true,
    topic: "New " + (201 + index)
  }));
  camMode = "resolve";
  await plugin.getRooms({ page: 1 });

  // 房间 3 最近被读过，LRU 下应保留；FIFO 会在这轮写入后被淘汰。
  camResolved = false;
  qualitiesSawCamResolved = null;
  await plugin.getPlayback({ roomId: "3" });
  assert.equal(qualitiesSawCamResolved, false);
});

test("proxy quality indexes stay stable when reachability changes between parses", async () => {
  const top = signedPlaylist(1080);
  const middle = signedPlaylist(720);
  const low = signedPlaylist(480);
  let topReachable = false;
  const { plugin, clock } = load((options) => {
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
    if (options.url === top) {
      return topReachable ? { status: 200, bodyText: playlistBody() } : httpStatus(503);
    }
    if (options.url === middle || options.url === low) {
      return { status: 200, bodyText: playlistBody() };
    }
    if (options.url.indexOf("https://edge-hls.") === 0) return httpStatus(404);
    throw new Error("unexpected request: " + options.url);
  });

  const first = await plugin.getPlayback({ roomId: "42" });
  assert.equal(Array.from(first[0].qualitys, (q) => q.qn).join(","), "10000,1080,720,480");
  assert.equal(first[0].qualitys[0].url, middle);

  // 播放缓存过期后重新解析，且最高档这次可达；档位 index 与 qn 的映射必须不变。
  clock.advance(21000);
  topReachable = true;
  const second = await plugin.getPlayback({ roomId: "42" });
  assert.equal(Array.from(second[0].qualitys, (q) => q.qn).join(","), "10000,1080,720,480");
  assert.equal(second[0].qualitys[1].url, top);
  assert.equal(second[0].qualitys[2].url, middle);
  assert.equal(second[0].qualitys[3].url, low);
});

test("proxy playback includes a verified direct group as the second CDN", async () => {
  const top = signedPlaylist(1080);
  const middle = signedPlaylist(720);
  const low = signedPlaylist(480);
  const masterUrl = "https://edge-hls.doppiocdn.org/hls/alice/master/alice_auto.m3u8";
  const master = [
    "#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,NAME=\"720p\"",
    "720.m3u8"
  ].join("\n");
  const { plugin, requests } = load(async (options) => {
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
    if (options.url === top) return httpStatus(503);
    if (options.url === middle || options.url === low) {
      // 让直连并行探测先完成，验证代理成功时也能带上已验证的第二 CDN。
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { status: 200, bodyText: playlistBody() };
    }
    if (options.url === masterUrl) return { status: 200, bodyText: master };
    if (options.url.indexOf("https://edge-hls.") === 0) return httpStatus(404);
    throw new Error("unexpected request: " + options.url);
  });

  const groups = await plugin.getPlayback({ roomId: "42" });

  assert.equal(groups.length, 2);
  assert.equal(groups[0].cdn, "proxy");
  assert.equal(groups[0].qualitys[0].url, middle);
  assert.equal(groups[1].cdn, "doppiocdn");
  assert.equal(groups[1].qualitys.length, 1);
  assert.equal(groups[1].qualitys[0].qn, 10000);
  assert.equal(groups[1].qualitys[0].url, masterUrl);
  assert.equal(groups[1].qualitys[0].requestContext.source, "direct");
  assert.equal(groups[1].qualitys[0].playbackHints.selectionBehavior, undefined);
  assert.equal(requests.filter((request) => request.url.indexOf("https://edge-hls.") === 0).length, 6);
});

test("refreshPlayback never returns the failed URL from the cache window", async () => {
  const qualities = [
    { title: "1080p", qn: 1080, url: signedPlaylist(1080) },
    { title: "720p", qn: 720, url: signedPlaylist(720) },
    { title: "480p", qn: 480, url: signedPlaylist(480) }
  ];
  const failed = signedPlaylist(720);
  let failPreferred = false;
  const { plugin, requests } = load((options) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") return ok({ qualitys: qualities });
    if (options.url === failed && failPreferred) return httpStatus(503);
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: playlistBody() };
    }
    throw new Error("unexpected request: " + options.url);
  });

  const groups = await plugin.getPlayback({ roomId: "42" });
  const selected = groups[0].qualitys.find((q) => q.qn === 720);
  assert.ok(selected);
  const qualityRequests = requests.filter((request) => request.url.indexOf("/qualities?") >= 0).length;

  // 刚失败 1 秒：签名仍在 5 秒快窗口内，但缓存候选必须排除刚失败的地址。
  failPreferred = true;
  const refreshed = await plugin.refreshPlayback({ quality: selected });

  assert.equal(refreshed.url, signedPlaylist(480));
  assert.notEqual(refreshed.url, failed);
  assert.equal(requests.filter((request) => request.url.indexOf("/qualities?") >= 0).length, qualityRequests);
});

test("refreshPlayback bypasses playback and qualities caches to sign a fresh URL", async () => {
  const oldUrls = [signedPlaylist(1080), signedPlaylist(720), signedPlaylist(480)];
  const newUrls = [1080, 720, 480].map((qn) =>
    PROXY + "/playlist?room=alice&qn=" + qn + "&exp=" + futureExp() + "&sig=v2-" + qn
  );
  let phase = 1;
  const { plugin, clock, requests } = load((options) => {
    if (options.url === CAM_URL) return ok(camData());
    if (options.url === PROXY + "/qualities?room=alice") {
      const urls = phase === 1 ? oldUrls : newUrls;
      return ok({
        qualitys: [1080, 720, 480].map((qn, index) => ({
          title: qn + "p",
          qn: qn,
          url: urls[index]
        }))
      });
    }
    if (phase === 2 && oldUrls.indexOf(options.url) >= 0) return httpStatus(503);
    if (options.url.indexOf(PROXY + "/playlist?") === 0) {
      return { status: 200, bodyText: playlistBody() };
    }
    if (options.url.indexOf("https://edge-hls.") === 0) return httpStatus(404);
    throw new Error("unexpected request: " + options.url);
  });

  const groups = await plugin.getPlayback({ roomId: "42" });
  const selected = groups[0].qualitys.find((q) => q.qn === 720);
  assert.equal(selected.url, oldUrls[1]);

  // 播放缓存 20 秒、清晰度缓存 15 秒都过期后刷新：必须重新取签名，
  // 且返回同一档位的新地址，而不是旧地址或降到更低档。
  phase = 2;
  clock.advance(21000);
  const refreshed = await plugin.refreshPlayback({ quality: selected });

  assert.equal(refreshed.qn, 720);
  assert.equal(refreshed.url, newUrls[1]);
  assert.notEqual(refreshed.url, oldUrls[1]);
  assert.equal(refreshed.requestContext.tier, "qn:720");
  assert.equal(requests.filter((request) => request.url.indexOf("/qualities?") >= 0).length, 2);
});

test("room models never fall back to a username for roomId", async () => {
  const models = [
    { id: 7, username: "numeric" },
    { userId: "88", username: "numeric-user-id" },
    { username: "only-name" }
  ];
  const { plugin } = load((options) => {
    if (options.url.indexOf(API + "/models?") === 0) return ok({ models });
    throw new Error("unexpected request: " + options.url);
  });

  const rooms = await plugin.getRooms({ page: 1 });

  assert.equal(rooms[0].roomId, "7");
  assert.equal(rooms[1].roomId, "88");
  assert.equal(rooms[2].roomId, "");
  assert.equal(rooms[2].userId, "only-name");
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
  assert.equal(manifest.hostBehavior.favoriteIdentityKey, "roomId");
  assert.equal(manifest.hostBehavior.supportsLiveEndPolling, true);
});
