(function () {
  "use strict";

  var API = "https://stripchat.com/api/front";
  var REFERER = "https://stripchat.com/";
  var CDN = "https://static-cdn.strpst.com";
  var PAGE_SIZE = 40;
  var AUTO_QN = 10000;
  var FALLBACK_QN_BASE = 9000;
  var PROXY_PROBE_TIMEOUT_MS = 2500;
  var SEGMENT_PROBE_TIMEOUT_MS = 1200;
  // 单次采样 64KB、连续两次取较差值：32KB 只能测到 TCP 突发速度，容易高估。
  var SEGMENT_PROBE_BYTES = 65536;
  var SEGMENT_PROBE_SAMPLES = 2;
  var SLOW_PLAYLIST_MS = 800;
  // 播放稳定性优先：常规档要求实测吞吐约为估算码率的 1.7 倍，
  // 最高档再留一倍余量，宁可低一档也不持续缓冲。
  var BANDWIDTH_SAFETY_RATIO = 0.6;
  var TOP_TIER_SAFETY_RATIO = 0.5;
  var CONSERVATIVE_KBPS = 2000;
  // 完全没有测速数据时最多给到约 720p 档，避免默认拉最高档后一直等缓冲。
  var NO_DATA_MAX_KBPS = 3000;
  // 同一房间最近选过的档位记忆：短时间内不升档，避免播放中途跳档。
  var QUALITY_MEMORY_TTL_MS = 300000;
  // 起播后这段时间内不再启动预热/测速探测，避免和播放器抢带宽。
  var PREWARM_QUIET_MS = 8000;
  // 起播总预算：超过后返回当前最优候选，不再继续等待剩余探测。
  var PLAYBACK_BUDGET_MS = 5000;
  var PLAYBACK_CAM_TIMEOUT_MS = 3000;
  var PLAYBACK_CAM_FAST_TIMEOUT_MS = 1500;
  var PLAYBACK_CACHE_TTL_MS = 20000;
  var CAM_CACHE_TTL_MS = 30000;
  var ROOM_NAME_TTL_MS = 300000;
  var QUALITIES_CACHE_TTL_MS = 15000;
  var MEASUREMENT_CACHE_TTL_MS = 90000;
  var CACHE_LIMIT = 256;
  var UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
  var HLS_HOSTS = ["doppiocdn.com", "doppiocdn.net", "doppiocdn.org"];
  // 0.3.2: 播放改走作者的解析代理（liveparse.carsonn.works），由代理解密
  // Mouflon 分片地址并返回带签名的干净清单；直连 HLS 仅作回退。
  var PROXY_BASE = "https://liveparse.carsonn.works/stripchatparse";
  // 同一房间的并发播放请求共享一次取流结果，避免反复请求代理/CDN。
  var playbackInFlight = Object.create(null);
  // 短期结果缓存：重进房间/刷新时直接复用，避免重复走 cam、清晰度和清单探测。
  // Map 保留插入顺序，读命中移到队尾后由 pruneCache 从队首淘汰，实现真 LRU。
  var playbackCache = new Map();
  var camCache = new Map();
  var roomNameCache = new Map();
  var roomIdCache = new Map();
  var qualitiesCache = new Map();
  var qualitiesInFlight = Object.create(null);
  var measurementCache = new Map();
  var measurementTasks = Object.create(null);
  var qualityMemory = new Map();
  var prewarmInFlight = Object.create(null);
  var camInFlight = Object.create(null);
  var lastPlaybackRequestAt = 0;

  function text(v) {
    if (v === null || v === undefined) return "";
    return String(v);
  }
  function isTruthyFlag(v) {
    if (v === true || v === 1) return true;
    var value = text(v).trim().toLowerCase();
    return value === "1" || value === "true";
  }
  function isFalseFlag(v) {
    if (v === false || v === 0) return true;
    var value = text(v).trim().toLowerCase();
    return value === "0" || value === "false";
  }
  function normalizeStatus(v) {
    return text(v).trim().toLowerCase();
  }
  function first(obj, keys, fallback) {
    for (var i = 0; i < keys.length; i++) {
      var v = obj && obj[keys[i]];
      if (v !== undefined && v !== null && v !== "") return v;
    }
    return fallback === undefined ? "" : fallback;
  }
  function queryEncode(v) { return encodeURIComponent(text(v)); }

  function fail(code, message, context) {
    Host.raise(code, message, context || {});
  }

  function httpErrorCode(status) {
    if (status === 401) return "AUTH_REQUIRED";
    if (status === 403) return "BLOCKED";
    if (status === 404) return "NOT_FOUND";
    if (status === 408 || status === 504) return "TIMEOUT";
    if (status === 429) return "RATE_LIMITED";
    return "UPSTREAM";
  }

  function cacheKey(v) { return text(v).trim().toLowerCase(); }

  function numericId(value) {
    var s = text(value).trim();
    return /^\d+$/.test(s) ? s : "";
  }

  function cloneValue(value) {
    if (value === null || value === undefined) return value;
    try { return JSON.parse(JSON.stringify(value)); }
    catch (e) { return value; }
  }

  function pruneCache(map) {
    if (map.size <= CACHE_LIMIT) return;
    var now = Date.now();
    var keys = Array.from(map.keys());
    for (var i = 0; i < keys.length; i++) {
      var entry = map.get(keys[i]);
      if (entry && entry.expiresAt <= now) map.delete(keys[i]);
    }
    // Map 的键顺序是插入顺序：队首就是最久未使用的条目。
    while (map.size > CACHE_LIMIT) {
      var oldest = map.keys().next().value;
      map.delete(oldest);
    }
  }

  function readCache(map, key) {
    var normalized = cacheKey(key);
    var entry = map.get(normalized);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      map.delete(normalized);
      return null;
    }
    // 读命中移到队尾，避免常用的房间被新条目挤出缓存。
    map.delete(normalized);
    map.set(normalized, entry);
    return entry.value;
  }

  function writeCache(map, key, value, ttlMs) {
    var normalized = cacheKey(key);
    if (!normalized) return;
    var now = Date.now();
    map.delete(normalized);
    map.set(normalized, { value: value, createdAt: now, expiresAt: now + ttlMs });
    pruneCache(map);
  }

  function boundedTimeout(timeoutMs, deadline) {
    if (!deadline) return timeoutMs;
    var left = deadline - Date.now();
    if (left <= 0) return 0;
    return Math.max(1, Math.min(timeoutMs, left));
  }

  function isUsablePlaybackUrl(url) {
    var value = text(url).trim();
    if (!value) return false;
    if (value.indexOf(PROXY_BASE + "/playlist?") === 0) return isSignedProxyPlaylistUrl(value);
    return /^https?:\/\//i.test(value);
  }

  function rememberRoomName(id, name) {
    var normalized = cacheKey(id);
    var value = text(name).trim();
    if (!normalized || !value) return;
    writeCache(roomNameCache, normalized, value, ROOM_NAME_TTL_MS);
  }

  function cachedRoomName(id) {
    return text(readCache(roomNameCache, id)).trim();
  }

  function rememberRoomId(name, id) {
    var normalized = cacheKey(name);
    var value = text(id).trim();
    if (!normalized || !value || !/^\d+$/.test(value)) return;
    writeCache(roomIdCache, normalized, value, ROOM_NAME_TTL_MS);
  }

  function cachedRoomId(name) {
    return text(readCache(roomIdCache, name)).trim();
  }

  function readPlaybackCache(key) {
    var normalized = cacheKey(key);
    var entry = playbackCache.get(normalized);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      playbackCache.delete(normalized);
      return null;
    }
    var groups = entry.value || [];
    for (var i = 0; i < groups.length; i++) {
      var list = groups[i] && groups[i].qualitys || [];
      for (var j = 0; j < list.length; j++) {
        if (!isUsablePlaybackUrl(list[j].url)) {
          playbackCache.delete(normalized);
          return null;
        }
      }
    }
    playbackCache.delete(normalized);
    playbackCache.set(normalized, entry);
    return { groups: cloneValue(groups), createdAt: entry.createdAt };
  }

  function writePlaybackCache(key, groups) {
    if (!groups || !groups.length) return;
    var ttl = cacheTtlForGroups(groups);
    if (ttl <= 0) return;
    var value = cloneValue(groups);
    var normalized = cacheKey(key);
    if (!normalized) return;
    var now = Date.now();
    playbackCache.delete(normalized);
    playbackCache.set(normalized, { value: value, createdAt: now, expiresAt: now + ttl });
    pruneCache(playbackCache);
  }

  function readQualitiesCache(username) {
    var list = readCache(qualitiesCache, username);
    if (!Array.isArray(list)) return null;
    var valid = [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && isSignedProxyPlaylistUrl(list[i].url)) valid.push(cloneValue(list[i]));
    }
    return valid.length ? valid : null;
  }

  function writeQualitiesCache(username, list) {
    if (!Array.isArray(list) || !list.length) return;
    var urls = [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].url) urls.push(list[i].url);
    }
    var ttl = cacheTtlForUrls(urls, QUALITIES_CACHE_TTL_MS);
    if (ttl <= 0) return;
    writeCache(qualitiesCache, username, cloneValue(list), ttl);
  }

  function measurementCacheKey(roomId, quality) {
    return cacheKey(roomId) + "|qn:" + effectiveQn(quality);
  }

  // 播放标识可能是数字房间 ID，也可能是用户名；两种键要读写同一份测速结果。
  function measurementAliases(ids) {
    var aliases = [];
    function add(value) {
      var key = cacheKey(value);
      if (key && aliases.indexOf(key) < 0) aliases.push(key);
    }
    for (var i = 0; i < ids.length; i++) {
      var id = text(ids[i]).trim();
      if (!id) continue;
      add(id);
      var name = cachedRoomName(id);
      if (name) add(name);
      var numeric = cachedRoomId(id);
      if (numeric) add(numeric);
    }
    return aliases;
  }

  function measurementKeysFor(ids, quality) {
    var aliases = measurementAliases(ids);
    var keys = [];
    for (var i = 0; i < aliases.length; i++) {
      keys.push(measurementCacheKey(aliases[i], quality));
    }
    return keys;
  }

  function readMeasurementCacheFor(ids, quality) {
    var keys = measurementKeysFor(ids, quality);
    for (var i = 0; i < keys.length; i++) {
      var sample = readMeasurementCache(keys[i]);
      if (sample) return sample;
    }
    return null;
  }

  function writeMeasurementCacheFor(ids, quality, sample) {
    if (!sample) return;
    var keys = measurementKeysFor(ids, quality);
    for (var i = 0; i < keys.length; i++) writeMeasurementCache(keys[i], sample);
  }

  function readMeasurementCache(key) {
    return readCache(measurementCache, key);
  }

  function writeMeasurementCache(key, sample) {
    if (!sample) return;
    var value = { elapsedMs: Math.max(1, Number(sample.elapsedMs) || 1), at: Date.now() };
    if (sample.kbps) value.kbps = sample.kbps;
    writeCache(measurementCache, key, value, MEASUREMENT_CACHE_TTL_MS);
  }

  function measurementTaskKey(ids, quality) {
    var aliases = measurementAliases(ids);
    return (aliases.length ? aliases.sort().join("|") : "unknown") + "|qn:" + effectiveQn(quality);
  }

  // 同一房间同一档位只跑一次测速，预热与起播的探测不会重复。
  function measureRoomThroughput(ids, selected) {
    var key = measurementTaskKey(ids, selected.quality);
    if (measurementTasks[key]) return measurementTasks[key];
    var task = measurePlaybackThroughput(selected).then(function (sample) {
      if (sample) writeMeasurementCacheFor(ids, selected.quality, sample);
      return sample;
    }).catch(function () {
      return null;
    }).then(function (sample) {
      if (measurementTasks[key] === task) delete measurementTasks[key];
      return sample;
    });
    measurementTasks[key] = task;
    return task;
  }

  function notePlaybackRequest() {
    lastPlaybackRequestAt = Date.now();
  }

  function playbackRequestRecent() {
    return lastPlaybackRequestAt > 0 && Date.now() - lastPlaybackRequestAt < PREWARM_QUIET_MS;
  }

  // 房间最近一次实际下发/播放的档位。用于避免刷新与重进时来回跳档：
  // 有测速数据时只允许降档，没数据时沿用记忆档位，而不是回到默认档。
  function readQualityMemoryFor(ids) {
    var aliases = measurementAliases(ids);
    var newest = null;
    for (var i = 0; i < aliases.length; i++) {
      var entry = readCache(qualityMemory, aliases[i]);
      if (!entry || !entry.qn) continue;
      if (!newest || (Number(entry.at) || 0) > (Number(newest.at) || 0)) newest = entry;
    }
    return newest;
  }

  function writeQualityMemoryFor(ids, qn, measured) {
    var value = Number(qn) || 0;
    if (!value) return;
    var aliases = measurementAliases(ids);
    var entry = { qn: value, measured: !!measured, at: Date.now() };
    for (var i = 0; i < aliases.length; i++) {
      writeCache(qualityMemory, aliases[i], entry, QUALITY_MEMORY_TTL_MS);
    }
  }

  function qualityConcreteQn(quality) {
    var context = quality && quality.requestContext;
    if (context && context.resolvedQn !== undefined && context.resolvedQn !== null) {
      return Number(context.resolvedQn) || 0;
    }
    return effectiveQn(quality);
  }

  function qualityAtOrBelow(qualities, startIndex, qn) {
    var wanted = Number(qn) || 0;
    if (!wanted) return null;
    var best = null;
    for (var i = Math.max(0, Number(startIndex) || 0); i < qualities.length; i++) {
      var candidateQn = effectiveQn(qualities[i]);
      if (!candidateQn || candidateQn > wanted) continue;
      if (!best || candidateQn > effectiveQn(best)) best = qualities[i];
    }
    return best;
  }

  function absUrl(u) {
    u = text(u).trim();
    if (!u) return "";
    if (/^https?:\/\//i.test(u)) return u;
    if (u.indexOf("//") === 0) return "https:" + u;
    if (/^(data|blob):/i.test(u)) return u;
    if (u.charAt(0) === "/") return CDN + u;
    return CDN + "/" + u;
  }

  async function requestJSON(url, timeoutMs, stage) {
    var requestTimeout = timeoutMs === undefined ? 15000 : Number(timeoutMs);
    var context = { stage: text(stage) || "api" };
    if (!(requestTimeout > 0)) fail("TIMEOUT", "播放解析超时", context);
    var response;
    try {
      response = await Host.http.request({
        url: url,
        method: "GET",
        timeoutMs: requestTimeout,
        headers: {
          "Accept": "application/json, text/plain, */*",
          "Referer": REFERER,
          "Origin": "https://stripchat.com",
          "X-Requested-With": "XMLHttpRequest",
          "User-Agent": UA
        }
      });
    } catch (error) {
      if (error && error.code) throw error;
      fail("NETWORK", "Stripchat API 网络请求失败", context);
    }
    var status = Number(response && response.status || 0);
    var body = response && response.bodyText;
    if (status < 200 || status >= 300) {
      context.httpStatus = status;
      fail(httpErrorCode(status), "Stripchat API 请求失败（HTTP " + status + "）", context);
    }
    if (typeof body !== "string" || !body.length) {
      context.httpStatus = status;
      fail("INVALID_RESPONSE", "Stripchat API 返回空数据", context);
    }
    try { return JSON.parse(body); }
    catch (e) {
      context.httpStatus = status;
      fail("PARSE", "Stripchat API 返回格式无法识别", context);
    }
  }

  async function requestText(url, timeoutMs) {
    var requestTimeout = timeoutMs === undefined ? 4500 : Number(timeoutMs);
    if (!(requestTimeout > 0)) throw new Error("播放解析超时");
    var response = await Host.http.request({
      url: url,
      method: "GET",
      timeoutMs: requestTimeout,
      successCacheTTLms: 0,
      failureCacheTTLms: 500,
      headers: {
        "Accept": "*/*",
        "Referer": REFERER,
        "Origin": "https://stripchat.com",
        "User-Agent": UA
      }
    });
    var status = Number(response && response.status || 0);
    var body = response && response.bodyText;
    if (status < 200 || status >= 300) return null;
    if (typeof body !== "string" || !body.length) return null;
    return body;
  }

  function unwrapModels(data) {
    if (!data) return [];
    if (Array.isArray(data)) return data;
    if (Array.isArray(data.models)) return data.models;
    if (Array.isArray(data.rooms)) return data.rooms;
    if (Array.isArray(data.items)) return data.items;
    if (data.data) {
      if (Array.isArray(data.data)) return data.data;
      if (Array.isArray(data.data.models)) return data.data.models;
      if (Array.isArray(data.data.rooms)) return data.data.rooms;
      if (Array.isArray(data.data.items)) return data.data.items;
    }
    if (Array.isArray(data.blocks)) {
      var out = [];
      for (var i = 0; i < data.blocks.length; i++) {
        var block = data.blocks[i] || {};
        var list = block.models || block.rooms || block.items;
        if (Array.isArray(list)) {
          for (var j = 0; j < list.length; j++) out.push(list[j]);
        }
      }
      return out;
    }
    return [];
  }

  function normalizeModel(model) {
    model = model || {};
    var user = model.user || model.userInfo || model;
    var username = text(first(user, ["username", "userName", "name"], first(model, ["username", "userName"], "")));
    var id = text(first(user, ["id", "userId", "modelId"], first(model, ["id", "userId", "modelId"], "")));
    var title = text(first(model, ["topic", "roomTitle", "title", "description"], first(user, ["topic"], username)));
    var cover = absUrl(first(model, [
      "previewUrlThumbSmall", "previewUrl", "preview", "snapshotUrl", "snapshot",
      "popularSnapshotUrl", "roomCover", "image"
    ], ""));
    var avatar = absUrl(first(user, ["avatarUrl", "avatar", "userHeadImg", "profileImage"], first(model, ["avatarUrl", "avatar"], "")));
    if (!cover) cover = avatar;
    var online = first(model, ["isOnline", "isLive", "online"], first(user, ["isOnline", "isLive"], false));
    var viewers = first(model, ["viewersCount", "viewers", "numUsers", "liveWatchedCount"], null);
    var status = normalizeStatus(first(model, ["status"], first(user, ["status"], "")));
    var liveState = "0";
    if (isTruthyFlag(online) || status === "public" || status === "groupshow") liveState = "1";
    if (status && status !== "public" && status !== "groupshow") liveState = "0";

    return {
      userName: username,
      roomTitle: title || username,
      roomCover: cover,
      userHeadImg: avatar || cover,
      liveState: liveState,
      userId: id || username,
      // 宿主的收藏主键默认是 roomId：这里只放数字房间 ID，
      // 绝不能用用户名兜底，否则同一主播会在不同接口间分裂成两个收藏身份。
      roomId: numericId(id),
      liveWatchedCount: viewers === null || viewers === undefined ? "" : text(viewers)
    };
  }

  function dedupeRooms(models) {
    var seen = Object.create(null);
    var out = [];
    for (var i = 0; i < models.length; i++) {
      var room = normalizeModel(models[i]);
      var key = room.userId || room.userName;
      if (!room.userName || !key || seen[key]) continue;
      seen[key] = true;
      // 列表阶段就记住房间 ID -> 用户名，用户点进播放时可立即并行拉取代理清晰度。
      rememberRoomName(room.roomId, room.userName);
      rememberRoomName(room.userName, room.userName);
      rememberRoomId(room.userName, room.roomId);
      out.push(room);
    }
    return out;
  }

  async function resolveUserId(idOrName, deadline) {
    var s = text(idOrName).trim();
    if (!s) fail("INVALID_ARGS", "缺少主播标识", { stage: "user-id" });
    if (/^\d+$/.test(s)) return s;
    var data = await requestJSON(API + "/users/user-ids/" + queryEncode(s), boundedTimeout(15000, deadline), "user-id");
    if (typeof data === "number") return text(data);
    if (data && data.userId) return text(data.userId);
    if (data && data.id) return text(data.id);
    if (data && data.ids && data.ids[s]) return text(data.ids[s]);
    if (data && typeof data === "object") {
      var keys = Object.keys(data);
      for (var i = 0; i < keys.length; i++) {
        var v = data[keys[i]];
        if (typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v))) return text(v);
      }
    }
    return s;
  }

  async function fetchCamRemote(id, fetchDeadline) {
    var data = await requestJSON(
      API + "/v2/models/" + queryEncode(id) + "/cam",
      boundedTimeout(15000, fetchDeadline),
      "cam"
    );
    return { id: id, data: data };
  }

  async function fetchCam(idOrName, deadline, timeoutCap) {
    var key = cacheKey(idOrName);
    var cached = readCache(camCache, key);
    if (cached) return cloneValue(cached);
    var fetchDeadline = deadline;
    if (timeoutCap) {
      var capDeadline = Date.now() + timeoutCap;
      fetchDeadline = deadline ? Math.min(deadline, capDeadline) : capDeadline;
    }
    var id = text(cachedRoomId(idOrName)).trim() || await resolveUserId(idOrName, fetchDeadline);
    var idKey = cacheKey(id);
    // 用户名与数字 ID 指向同一房间时复用同一份 cam 缓存与并发任务，
    // 避免 getRoomDetail/getLiveState/getPlayback 用不同标识各打一次 cam API。
    var byId = readCache(camCache, idKey);
    if (byId) return cloneValue(byId);
    if (camInFlight[idKey]) return cloneValue(await camInFlight[idKey]);
    var task = fetchCamRemote(id, fetchDeadline);
    camInFlight[idKey] = task;
    try {
      var result = await task;
      writeCache(camCache, key, cloneValue(result), CAM_CACHE_TTL_MS);
      writeCache(camCache, id, cloneValue(result), CAM_CACHE_TTL_MS);
      return cloneValue(result);
    } finally {
      if (camInFlight[idKey] === task) delete camInFlight[idKey];
    }
  }

  function extractUser(camData) {
    var root = camData || {};
    var userWrap = root.user || {};
    var user = userWrap.user || userWrap;
    return user || {};
  }

  function camInfoFromFetch(fetched, fallbackId) {
    var data = fetched && fetched.data || {};
    var cam = data.cam || {};
    var user = extractUser(data);
    var status = normalizeStatus(first(user, ["status"], ""));
    var isLive = first(user, ["isLive"], first(cam, ["isCamActive", "isCamAvailable"], false));
    var playbackId = text(fetched && fetched.id) || text(fallbackId);
    var username = text(first(user, ["username"], "")) || text(fallbackId);
    var streamName = text(first(cam, ["streamName"], fetched && fetched.id)) || username;
    return {
      cam: cam,
      user: user,
      status: status,
      isLive: isLive,
      playbackId: playbackId,
      username: username,
      streamName: streamName
    };
  }

  function assertPublicCam(info) {
    if (!info) return;
    if (info.status && info.status !== "public" && info.status !== "groupshow") {
      if (info.status === "private" || info.status === "p2p" || info.status === "password") {
        fail("AUTH_REQUIRED", "主播当前在私密直播（状态: " + info.status + "）", {
          stage: "playback",
          roomStatus: info.status
        });
      }
      fail("NOT_LIVE", "主播当前不在公开直播（状态: " + info.status + "）", {
        stage: "playback",
        roomStatus: info.status
      });
    }
    if (isFalseFlag(info.isLive)) {
      fail("NOT_LIVE", "主播未开播", { stage: "playback" });
    }
  }

  async function getModelDetail(idOrName, skipPrewarm) {
    var fetched = await fetchCam(idOrName);
    var cam = (fetched.data && fetched.data.cam) || {};
    var user = extractUser(fetched.data);
    var model = {
      id: first(user, ["id"], fetched.id),
      username: first(user, ["username"], idOrName),
      topic: first(cam, ["topic"], first(user, ["topic"], "")),
      snapshot: first(cam, ["snapshotUrl", "snapshot", "previewUrlThumbSmall"], ""),
      avatarUrl: first(user, ["avatarUrl", "avatar"], ""),
      isLive: first(user, ["isLive", "isOnline"], first(cam, ["isCamActive", "isCamAvailable"], false)),
      viewersCount: first(cam, ["viewersCount", "viewers"], null),
      status: first(user, ["status"], first(cam, ["status"], ""))
    };
    var room = normalizeModel(model);
    room.userId = text(model.id) || text(model.username);
    room.roomId = numericId(model.id);
    rememberRoomName(room.roomId, room.userName);
    rememberRoomName(room.userName, room.userName);
    rememberRoomId(room.userName, room.roomId);
    // 详情页通常紧挨着播放请求：直播中预热清晰度并采样最高档吞吐。
    // 直播状态轮询也会走这里，跳过预热避免周期性重复消耗流量。
    if (!skipPrewarm && room.liveState === "1") prewarmRoomPlayback(room.userName, room.roomId);
    return room;
  }

  function resolvePlaylistUrl(baseUrl, childUrl) {
    var child = text(childUrl).trim();
    if (!child) return "";
    if (/^https?:\/\//i.test(child)) return child;
    if (child.indexOf("//") === 0) return "https:" + child;
    var base = text(baseUrl);
    var originMatch = base.match(/^(https?:\/\/[^/]+)/i);
    if (child.charAt(0) === "/") return originMatch ? originMatch[1] + child : child;
    var slash = base.lastIndexOf("/");
    return (slash >= 0 ? base.slice(0, slash + 1) : base + "/") + child;
  }

  function isHlsPlaylist(body) {
    if (typeof body !== "string") return false;
    var value = body.replace(/^\uFEFF/, "").trim();
    if (value.indexOf("#EXTM3U") !== 0) return false;
    // 只有 #EXTM3U 还不够，至少要有一个清单标签，避免把错误页当成可播放地址。
    return /#EXT-X-STREAM-INF:|#EXTINF:|#EXT-X-TARGETDURATION:|#EXT-X-MEDIA-SEQUENCE:/.test(value);
  }

  function parseMasterQualities(masterText, masterUrl) {
    var qualities = [];
    if (!masterText) return qualities;
    var lines = masterText.replace(/^\uFEFF/, "").split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = text(lines[i]).trim();
      if (line.toUpperCase().indexOf("#EXT-X-STREAM-INF:") !== 0) continue;
      var nameMatch = line.match(/NAME="([^"]+)"/i);
      var resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
      var bwMatch = line.match(/BANDWIDTH=(\d+)/i);
      var next = "";
      for (var j = i + 1; j < lines.length; j++) {
        var candidate = text(lines[j]).trim();
        if (candidate && candidate.charAt(0) !== "#") { next = candidate; break; }
      }
      if (!next) continue;
      var title = nameMatch ? nameMatch[1] : (resMatch ? (resMatch[2] + "p") : "auto");
      var qn = 0;
      if (resMatch) qn = Number(resMatch[2]) || 0;
      else if (/1080/.test(title)) qn = 1080;
      else if (/720/.test(title)) qn = 720;
      else if (/480/.test(title)) qn = 480;
      else if (/240/.test(title)) qn = 240;
      qualities.push({
        title: title,
        qn: qn,
        bandwidth: bwMatch ? Number(bwMatch[1]) : 0,
        url: resolvePlaylistUrl(masterUrl, next)
      });
    }
    // 有些 master 会重复声明同一子清单；按 URL 去重，避免播放器出现重复档位。
    var unique = [];
    var seen = Object.create(null);
    for (var k = 0; k < qualities.length; k++) {
      if (!qualities[k].url || seen[qualities[k].url]) continue;
      seen[qualities[k].url] = true;
      unique.push(qualities[k]);
    }
    unique.sort(function (a, b) {
      return (b.qn || 0) - (a.qn || 0) || (b.bandwidth || 0) - (a.bandwidth || 0);
    });
    return unique;
  }

  function buildMasterUrls(streamName) {
    var auto = [];
    var standard = [];
    var streamPath = encodeURIComponent(text(streamName));
    for (var i = 0; i < HLS_HOSTS.length; i++) {
      var host = HLS_HOSTS[i];
      var base = "https://edge-hls." + host + "/hls/" + streamPath + "/master/";
      auto.push(base + streamPath + "_auto.m3u8");
      standard.push(base + streamPath + ".m3u8");
    }
    return { auto: auto, standard: standard };
  }

  async function findFirstValidMaster(urls, deadline) {
    // 并发探测并采用“首个有效结果”策略：不再等最慢的 CDN 请求结束。
    var pending = [];
    for (var i = 0; i < urls.length; i++) {
      var timeout = boundedTimeout(4500, deadline);
      if (timeout <= 0) break;
      pending.push({
        index: i,
        promise: requestText(urls[i], timeout).then(function (index, body) {
          return { index: index, value: isHlsPlaylist(body) ? { url: urls[index], body: body } : null };
        }.bind(null, i)).catch(function (index) {
          return { index: index, value: null };
        }.bind(null, i))
      });
    }
    while (pending.length) {
      var settled = await Promise.race(pending.map(function (item) { return item.promise; }));
      if (settled.value) return settled.value;
      pending = pending.filter(function (item) { return item.index !== settled.index; });
      if (boundedTimeout(4500, deadline) <= 0) break;
    }
    return null;
  }

  function inspectPlaylist(url, timeoutMs) {
    var started = Date.now();
    return requestText(url, timeoutMs || PROXY_PROBE_TIMEOUT_MS).then(function (body) {
      if (!isHlsPlaylist(body)) return null;
      return { body: body, elapsedMs: Math.max(1, Date.now() - started) };
    }).catch(function () { return null; });
  }

  function unverifiedTop(qualities, failed) {
    if (failed) {
      for (var i = 0; i < qualities.length; i++) {
        if (failed[qualities[i].url]) continue;
        return { quality: qualities[i], body: "", elapsedMs: 0, timedOut: true };
      }
    }
    // 所有候选都在探测中失败时仍交回最高档：清单探测超时不一定代表播放器拉流失败。
    return { quality: qualities[0], body: "", elapsedMs: 0, timedOut: true };
  }

  // 先探测最高档；命中时只发一个请求。最高档失败后再并发探测其余档位，
  // 取最先成功的档位，而不是按数组顺序等待最慢的超时。
  // 总预算耗尽时返回首个尚未确认失败的候选，交给播放器先尝试连接。
  async function selectReachableQuality(qualities, deadline, onFirstFailure) {
    var unique = [];
    var seen = Object.create(null);
    for (var u = 0; u < qualities.length; u++) {
      var candidate = qualities[u];
      if (!candidate || !candidate.url || seen[candidate.url]) continue;
      seen[candidate.url] = true;
      unique.push(candidate);
    }
    if (!unique.length) return null;
    var failed = Object.create(null);
    var firstTimeout = boundedTimeout(PROXY_PROBE_TIMEOUT_MS, deadline);
    if (firstTimeout <= 0) return unverifiedTop(unique, failed);
    var first = await inspectPlaylist(unique[0].url, firstTimeout);
    if (first) return { quality: unique[0], body: first.body, elapsedMs: first.elapsedMs };
    failed[unique[0].url] = true;
    if (onFirstFailure) {
      // 最高档不可达时立刻并行启动直连兜底，不让“代理失败 → 直连”继续串行等待。
      try { onFirstFailure(); } catch (e) {}
    }
    if (boundedTimeout(PROXY_PROBE_TIMEOUT_MS, deadline) <= 0) return unverifiedTop(unique, failed);

    var rest = unique.slice(1);
    var pending = [];
    for (var i = 0; i < rest.length; i++) {
      var restTimeout = boundedTimeout(PROXY_PROBE_TIMEOUT_MS, deadline);
      if (restTimeout <= 0) break;
      pending.push({
        index: i,
        promise: inspectPlaylist(rest[i].url, restTimeout).then(function (index, probe) {
          return { index: index, value: probe };
        }.bind(null, i))
      });
    }
    while (pending.length) {
      var settled = await Promise.race(pending.map(function (item) { return item.promise; }));
      if (settled.value) {
        return { quality: rest[settled.index], body: settled.value.body, elapsedMs: settled.value.elapsedMs };
      }
      failed[rest[settled.index].url] = true;
      pending = pending.filter(function (item) { return item.index !== settled.index; });
      if (boundedTimeout(PROXY_PROBE_TIMEOUT_MS, deadline) <= 0) break;
    }
    if (boundedTimeout(PROXY_PROBE_TIMEOUT_MS, deadline) <= 0) return unverifiedTop(unique, failed);
    return null;
  }

  function mediaSegmentUrls(playlistText, playlistUrl, limit) {
    var urls = [];
    if (!playlistText) return urls;
    var max = Math.max(1, Number(limit) || 1);
    var lines = text(playlistText).replace(/^\uFEFF/, "").split(/\r?\n/);
    var expectSegment = false;
    for (var i = 0; i < lines.length; i++) {
      var line = text(lines[i]).trim();
      if (!line) continue;
      if (line.indexOf("#EXTINF:") === 0) { expectSegment = true; continue; }
      if (line.charAt(0) === "#") continue;
      if (!expectSegment) continue;
      urls.push(resolvePlaylistUrl(playlistUrl, line));
      expectSegment = false;
      if (urls.length >= max) break;
    }
    return urls;
  }

  function base64ByteLength(value) {
    if (typeof value !== "string" || !value.length) return 0;
    var padding = 0;
    if (value.charAt(value.length - 1) === "=") padding++;
    if (value.length > 1 && value.charAt(value.length - 2) === "=") padding++;
    return Math.floor(value.length * 3 / 4) - padding;
  }

  // 用 Range 只拉取分片前 64KB，避免为了测速把整段视频下载一遍。
  async function requestSegmentSample(url, byteCount) {
    var wantBytes = Math.max(1024, Number(byteCount) || SEGMENT_PROBE_BYTES);
    var started = Date.now();
    var response = await Host.http.request({
      url: url,
      method: "GET",
      timeoutMs: SEGMENT_PROBE_TIMEOUT_MS,
      successCacheTTLms: 0,
      failureCacheTTLms: 0,
      headers: {
        "Accept": "*/*",
        "Accept-Encoding": "identity",
        "Range": "bytes=0-" + (wantBytes - 1),
        "Referer": REFERER,
        "Origin": "https://stripchat.com",
        "User-Agent": UA
      }
    });
    var status = Number(response && response.status || 0);
    if (status !== 200 && status !== 206) return null;
    var bytes = 0;
    if (response && typeof response.bodyBase64 === "string") {
      bytes = base64ByteLength(response.bodyBase64);
    }
    if (!bytes && response && typeof response.bodyText === "string") {
      bytes = response.bodyText.length;
    }
    if (bytes < 1024) return null;
    var elapsed = Math.max(1, Date.now() - started);
    return { bytes: bytes, elapsedMs: elapsed, kbps: bytes * 8 / elapsed };
  }

  // 连续采样两个分片各 64KB，取较差的一次估算吞吐：
  // 32KB 单次采样经常只是 TCP 突发速度，按它选档会在播放中持续缓冲。
  async function measurePlaybackThroughput(selected) {
    var segmentUrls = mediaSegmentUrls(selected.body, selected.quality.url, SEGMENT_PROBE_SAMPLES);
    if (!segmentUrls.length) return null;
    var started = Date.now();
    var worst = null;
    var slowestElapsed = 1;
    for (var i = 0; i < segmentUrls.length; i++) {
      var sample = null;
      try {
        sample = await requestSegmentSample(segmentUrls[i], SEGMENT_PROBE_BYTES);
      } catch (e) {
        sample = null;
      }
      if (!sample) break;
      slowestElapsed = Math.max(slowestElapsed, Number(sample.elapsedMs) || 1);
      if (!worst || sample.kbps < worst.kbps) worst = sample;
    }
    if (!worst) return { elapsedMs: Math.max(1, Date.now() - started) };
    return { elapsedMs: slowestElapsed, kbps: worst.kbps };
  }

  function effectiveQn(quality) {
    var qn = Number(quality && quality.qn) || 0;
    if (qn > 0) return qn;
    var match = text(quality && quality.title).match(/(\d{3,4})p/i);
    return match ? Number(match[1]) : 0;
  }

  // 代理只返回 qn/title，没有标准 BANDWIDTH，这里用保守的档位码率估算。
  function estimateBitrateKbps(quality) {
    var qn = effectiveQn(quality);
    if (qn >= 1440) return 8000;
    if (qn >= 1080) return 5000;
    if (qn >= 720) return 3000;
    if (qn >= 540) return 2200;
    if (qn >= 480) return 1800;
    if (qn >= 360) return 1200;
    if (qn >= 240) return 800;
    return 2500;
  }

  function shouldMeasurePlayback(quality) {
    var qn = effectiveQn(quality);
    return qn >= 720 || qn === 0;
  }

  // 播放稳定性优先：最高档要求两倍余量，其余档要求约 1.7 倍余量；
  // 全都超预算时退回最低档，而不是把明显撑不住的档位交给播放器。
  function chooseSustainableQuality(qualities, startIndex, measurement) {
    var kbps = Number(measurement && measurement.kbps) || 0;
    for (var i = startIndex; i < qualities.length; i++) {
      var ratio = i === startIndex ? TOP_TIER_SAFETY_RATIO : BANDWIDTH_SAFETY_RATIO;
      if (estimateBitrateKbps(qualities[i]) <= kbps * ratio) return qualities[i];
    }
    return qualities[qualities.length - 1];
  }

  function chooseConservativeQuality(qualities, startIndex) {
    for (var i = startIndex; i < qualities.length; i++) {
      if (estimateBitrateKbps(qualities[i]) <= CONSERVATIVE_KBPS) return qualities[i];
    }
    return qualities[qualities.length - 1];
  }

  // 没有可用测速数据时按 720p 级别的估算码率封顶，避免默认拉最高档后持续缓冲；
  // 整个列表都高于该码率时只能使用首个可达档。
  function chooseDefaultQuality(qualities, startIndex) {
    for (var i = startIndex; i < qualities.length; i++) {
      if (estimateBitrateKbps(qualities[i]) <= NO_DATA_MAX_KBPS) return qualities[i];
    }
    return qualities[startIndex] || qualities[qualities.length - 1];
  }

  function chooseStableQuality(qualities, startIndex, measurement) {
    if (measurement) {
      if (measurement.kbps) return chooseSustainableQuality(qualities, startIndex, measurement);
      if (measurement.elapsedMs >= SEGMENT_PROBE_TIMEOUT_MS * 0.8) {
        return chooseConservativeQuality(qualities, startIndex);
      }
    }
    return chooseDefaultQuality(qualities, startIndex);
  }

  function measurementHasData(measurement) {
    if (!measurement) return false;
    return !!measurement.kbps || measurement.elapsedMs >= SEGMENT_PROBE_TIMEOUT_MS * 0.8;
  }

  // 结合房间最近档位保证"有信号只降不升、没信号不改档"：
  // 回退到缓存/刷新时不会因为测速缓存过期又跳回默认档或更高档。
  function applyQualityMemory(qualities, startIndex, playQuality, ids, measurement, hasSignal) {
    var memory = readQualityMemoryFor(ids);
    var chosenQn = effectiveQn(playQuality) || 0;
    if (memory && memory.qn) {
      var rememberedTier = qualityAtOrBelow(qualities, startIndex, memory.qn);
      var capped = false;
      if (!hasSignal) {
        capped = true;
      } else if (chosenQn > memory.qn) {
        var freshSample = Number(measurement && measurement.at) > Number(memory.at);
        capped = !!memory.measured || !freshSample;
      }
      if (capped && rememberedTier) {
        playQuality = rememberedTier;
        chosenQn = effectiveQn(playQuality) || chosenQn;
      }
    }
    var measuredNow = !!hasSignal || (memory ? !!memory.measured : false);
    writeQualityMemoryFor(ids, chosenQn, measuredNow);
    return playQuality;
  }

  async function getCategories() {
    return [{
      id: "girls",
      title: "女生",
      icon: "",
      biz: "",
      subList: [
        { id: "girls", parentId: "girls", title: "全部", icon: "", biz: "" },
        { id: "couples", parentId: "girls", title: "情侣", icon: "", biz: "" },
        { id: "men", parentId: "girls", title: "男主播", icon: "", biz: "" },
        { id: "trans", parentId: "girls", title: "跨性别", icon: "", biz: "" }
      ]
    }];
  }

  async function getRooms(payload) {
    payload = payload || {};
    var page = Math.floor(Number(payload.page));
    if (!isFinite(page) || page < 1) page = 1;
    var offset = (page - 1) * PAGE_SIZE;
    var category = text(payload.id || payload.categoryId || "girls") || "girls";

    var url = API + "/models?limit=" + PAGE_SIZE + "&offset=" + offset +
      "&primaryTag=" + queryEncode(category);
    try {
      var data = await requestJSON(url, undefined, "rooms");
      var rooms = dedupeRooms(unwrapModels(data));
      if (rooms.length) return rooms;
    } catch (e) {}

    var url2 = API + "/v2/models?limit=" + PAGE_SIZE + "&offset=" + offset +
      "&primaryTag=" + queryEncode(category) + "&device=desktop";
    var data2 = await requestJSON(url2, undefined, "rooms-fallback");
    return dedupeRooms(unwrapModels(data2));
  }

  async function search(payload) {
    payload = payload || {};
    var keyword = text(payload.keyword || payload.query || payload.searchText || "").trim();
    if (!keyword) return [];
    var lastError = null;
    try {
      var url = API + "/v4/models/search/suggestion?query=" + queryEncode(keyword) +
        "&limit=40&primaryTag=girls";
      var data = await requestJSON(url, undefined, "search");
      var rooms = dedupeRooms(unwrapModels(data));
      if (rooms.length) return rooms;
    } catch (e) {
      lastError = e;
    }
    try {
      var detail = await getModelDetail(keyword);
      if (detail && detail.userName) return [detail];
    } catch (e2) {
      lastError = e2;
    }
    if (lastError) throw lastError;
    return [];
  }

  async function getRoomDetail(payload) {
    payload = payload || {};
    var idOrName = payload.roomId || payload.userId || payload.userName || payload.username || "";
    if (!idOrName) fail("INVALID_ARGS", "缺少主播标识", { stage: "room-detail" });
    return await getModelDetail(idOrName);
  }

  async function getLiveState(payload) {
    var idOrName = payload && (payload.roomId || payload.userId || payload.userName || payload.username || "");
    if (!idOrName) fail("INVALID_ARGS", "缺少主播标识", { stage: "live-state" });
    var room = await getModelDetail(idOrName, true);
    return { liveState: room.liveState, room: room };
  }

  function proxyQualitiesUrl(username) {
    return PROXY_BASE + "/qualities?room=" + encodeURIComponent(text(username));
  }

  // 只接受代理返回的带签名清单地址（/playlist? + exp + sig）
  function signedExpiryMs(url) {
    var match = text(url).match(/[?&]exp=(\d+)/);
    if (!match) return 0;
    var expires = Number(match[1]);
    if (!isFinite(expires) || expires <= 0) return 0;
    // 兼容秒/毫秒时间戳。
    return expires < 1000000000000 ? expires * 1000 : expires;
  }

  function cacheTtlForUrls(urls, ttlMs) {
    var ttl = ttlMs;
    var now = Date.now();
    for (var i = 0; i < urls.length; i++) {
      // 只让代理签名地址的 exp 影响缓存；直连 CDN 的同名参数语义不同。
      if (text(urls[i]).indexOf(PROXY_BASE + "/playlist?") !== 0) continue;
      var expires = signedExpiryMs(urls[i]);
      // 给播放器留出 5 秒启动余量，缓存不能超过签名有效期。
      if (expires) ttl = Math.min(ttl, expires - now - 5000);
    }
    return Math.max(0, ttl);
  }

  function cacheTtlForGroups(groups) {
    var urls = [];
    for (var i = 0; i < groups.length; i++) {
      var list = groups[i] && groups[i].qualitys || [];
      for (var j = 0; j < list.length; j++) {
        if (list[j] && list[j].url) urls.push(list[j].url);
      }
    }
    return cacheTtlForUrls(urls, PLAYBACK_CACHE_TTL_MS);
  }

  function isSignedProxyPlaylistUrl(url) {
    var value = text(url).trim();
    if (value.indexOf(PROXY_BASE + "/playlist?") !== 0 || !/[?&]sig=[^&]+/.test(value)) return false;
    var expires = signedExpiryMs(value);
    if (!expires) return false;
    return expires > Date.now() + 5000;
  }

  async function requestProxyJSON(url, username, timeoutMs) {
    var requestTimeout = timeoutMs === undefined ? 4000 : Number(timeoutMs);
    if (!(requestTimeout > 0)) throw new Error("播放解析超时");
    var response = await Host.http.request({
      url: url,
      method: "GET",
      // 签名清单有有效期，不能长时间复用 Host 缓存中的旧响应。
      timeoutMs: requestTimeout,
      headers: {
        "Accept": "application/json, text/plain, */*",
        "Referer": "https://stripchat.com/" + encodeURIComponent(text(username)),
        "Origin": "https://stripchat.com",
        "User-Agent": UA
      }
    });
    var status = Number(response && response.status || 0);
    var body = response && response.bodyText;
    if (status < 200 || status >= 300) return null;
    if (typeof body !== "string" || !body.length) return null;
    try { return JSON.parse(body); }
    catch (e) { return null; }
  }

  // 从代理拉取可用清晰度；只保留带签名的清单地址，失败返回空数组
  async function fetchProxyQualitiesRemote(username, deadline) {
    var timeout = boundedTimeout(4000, deadline);
    if (timeout <= 0) return [];
    var data = null;
    try {
      data = await requestProxyJSON(proxyQualitiesUrl(username), username, timeout);
    } catch (e) {
      return [];
    }
    if (!data) return [];
    var list = Array.isArray(data.qualitys)
      ? data.qualitys
      : (Array.isArray(data.qualities) ? data.qualities : []);
    var out = [];
    var seen = Object.create(null);
    for (var i = 0; i < list.length; i++) {
      var item = list[i] || {};
      var url = text(item.url).trim();
      if (!isSignedProxyPlaylistUrl(url) || seen[url]) continue;
      seen[url] = true;
      out.push({
        title: text(item.title).trim() || "清晰度",
        qn: Number(item.qn) || 0,
        url: url
      });
    }
    // 代理返回顺序不固定；同一分辨率优先保留首个有效签名地址。
    out.sort(function (a, b) { return b.qn - a.qn; });
    var unique = [];
    var seenQn = Object.create(null);
    for (var j = 0; j < out.length; j++) {
      var key = out[j].qn ? "qn:" + out[j].qn : "url:" + out[j].url;
      if (seenQn[key]) continue;
      seenQn[key] = true;
      unique.push(out[j]);
    }
    writeQualitiesCache(username, unique);
    return cloneValue(unique);
  }

  async function fetchProxyQualities(username, deadline, force) {
    var key = cacheKey(username);
    if (!key) return [];
    if (!force) {
      var cached = readQualitiesCache(username);
      if (cached) return cached;
    }
    if (qualitiesInFlight[key]) return await qualitiesInFlight[key];
    var task = fetchProxyQualitiesRemote(username, deadline);
    qualitiesInFlight[key] = task;
    try {
      return await task;
    } finally {
      if (qualitiesInFlight[key] === task) delete qualitiesInFlight[key];
    }
  }

  // 详情页预取，不阻塞界面；失败就当作没预热。
  // 先拿清晰度，再在后台采样最高档分片吞吐，点播放时可直接按实测结果选档。
  // 一旦开始起播就停止剩余探测，避免预热请求和播放器抢带宽。
  function prewarmRoomPlayback(username, roomId) {
    var name = text(username).trim();
    if (!name) return;
    var key = cacheKey(roomId || name);
    if (!key || prewarmInFlight[key]) return;
    var ids = [roomId, name];
    var task = (async function () {
      try {
        var list = await fetchProxyQualities(name, Date.now() + PLAYBACK_BUDGET_MS);
        if (!list.length || playbackRequestRecent()) return;
        var top = list[0];
        if (!shouldMeasurePlayback(top) || readMeasurementCacheFor(ids, top)) return;
        if (playbackRequestRecent()) return;
        var timeout = boundedTimeout(PROXY_PROBE_TIMEOUT_MS, Date.now() + PLAYBACK_BUDGET_MS);
        if (timeout <= 0) return;
        var probe = await inspectPlaylist(top.url, timeout);
        if (!probe || !probe.body || playbackRequestRecent()) return;
        // 探测清单期间可能已经完成测速/开始播放，避免重复探测或抢带宽。
        if (readMeasurementCacheFor(ids, top)) return;
        await measureRoomThroughput(ids, {
          quality: top,
          body: probe.body,
          elapsedMs: probe.elapsedMs
        });
      } catch (e) {}
    })();
    prewarmInFlight[key] = task;
    task.then(function () {
      if (prewarmInFlight[key] === task) delete prewarmInFlight[key];
    });
  }

  // 0.3.1 已验证的 LiveQualityModel 形态，保持不变
  function makeQuality(roomId, title, qn, url, headers, source, tier, resolvedQn) {
    var hints = {
      streamFormat: "hlsLive",
      latencyMode: "standard",
      isLive: true
    };
    // 代理清单是带有效期的签名地址：声明 refreshOnSelect 后，宿主在切档/换房准备阶段
    // 会调用 refreshPlayback 换新签名；直连地址没有签名，继续使用默认复用行为。
    if (text(source) === "proxy") hints.selectionBehavior = "refreshOnSelect";
    return {
      roomId: text(roomId),
      title: title,
      qn: qn,
      url: url,
      liveCodeType: "m3u8",
      liveType: "stripchat",
      userAgent: UA,
      headers: headers,
      // refreshPlayback 用稳定标识找回用户原先选择的线路/清晰度；
      // resolvedQn 记录自动档实际落到的分辨率，刷新时据此保持同档，避免中途跳档。
      // 宿主 requestContext 为 [String:String]，所有值必须是字符串，数字会导致整包解码失败。
      requestContext: {
        roomId: text(roomId),
        source: text(source),
        tier: text(tier),
        resolvedQn: text(Number(resolvedQn) || 0)
      },
      playbackHints: hints
    };
  }

  function playbackHeaders() {
    return {
      referer: REFERER,
      origin: "https://stripchat.com",
      "user-agent": UA
    };
  }

  function newDirectState(streamName) {
    return { streamName: text(streamName), task: null, value: undefined };
  }

  // 代理最高档失败时立即并行探测直连，避免“代理全失败 → 再等直连”的串行回退。
  function startDirectProbe(state, deadline) {
    if (!state || !state.streamName || state.task) return;
    if (boundedTimeout(4500, deadline) <= 0) return;
    var masterGroups = buildMasterUrls(state.streamName);
    state.task = findFirstValidMaster(masterGroups.auto.concat(masterGroups.standard), deadline)
      .then(function (value) {
        state.value = value;
        return value;
      })
      .catch(function () {
        state.value = null;
        return null;
      });
  }

  // 第二 CDN 组只包含已实际验证可达的直连 master/auto，
  // 不把未验证的直连档位交给宿主，避免 switchCDN 切到死地址。
  function buildVerifiedDirectGroup(master, playbackId) {
    return {
      cdn: "doppiocdn",
      displayName: "Stripchat 直连",
      requestContext: { roomId: text(playbackId) },
      qualitys: [makeQuality(
        playbackId, "自动", AUTO_QN, master.url, playbackHeaders(), "direct", "auto", 0
      )]
    };
  }

  async function buildProxyGroups(proxyQualities, playbackId, username, deadline, streamName, directState) {
    if (!proxyQualities || !proxyQualities.length) return null;
    var selected = await selectReachableQuality(proxyQualities, deadline, function () {
      startDirectProbe(directState, deadline);
    });
    if (!selected) {
      // 代理全失败但直连已验证成功时，直接返回直连，不再等 cam。
      if (directState && directState.value) {
        return await buildDirectGroups(streamName, playbackId, username, deadline, directState.value);
      }
      return null;
    }
    // 预算耗尽时如果直连已经验证成功，优先返回已验证的直连，而不是未验证的代理候选。
    if (selected.timedOut && directState && directState.value) {
      return await buildDirectGroups(streamName, playbackId, username, deadline, directState.value);
    }

    var bestProxy = selected.quality;
    var bestIndex = proxyQualities.indexOf(bestProxy);
    if (bestIndex < 0) bestIndex = 0;
    var playQuality = bestProxy;

    // 只有拿到清单正文才需要选档；预算耗尽时的未验证候选直接先交给播放器。
    if (selected.body) {
      var ids = [playbackId, username];
      var cachedMeasurement = readMeasurementCacheFor(ids, bestProxy);
      var slowPlaylist = selected.elapsedMs >= SLOW_PLAYLIST_MS;
      if (slowPlaylist) {
        // 清单本身已经慢，直接降档，不再追加测速。
        playQuality = chooseConservativeQuality(proxyQualities, bestIndex);
      } else {
        // 起播阶段不再发起测速：分片探测会和播放器首缓冲抢带宽。
        // 测速只来自详情页预热，起播直接复用其结果。
        playQuality = chooseStableQuality(proxyQualities, bestIndex, cachedMeasurement);
      }
      playQuality = applyQualityMemory(
        proxyQualities, bestIndex, playQuality, ids,
        slowPlaylist ? null : cachedMeasurement,
        slowPlaylist || measurementHasData(cachedMeasurement)
      );
    }

    var headers = playbackHeaders();
    var qualities = [];
    // 0.3.3: 自动档直接走可达的代理清单，不再经过 master
    // （master 多一跳，直播分片 2 秒一滑，播放器拿到第一片时已过期，卡在「正在连接」）
    qualities.push(makeQuality(
      playbackId, "自动", AUTO_QN, playQuality.url, headers, "proxy", "auto",
      effectiveQn(playQuality)
    ));
    // 始终保留完整档位列表：同房间重复解析时 auto 之后的 index 与 qn 一一对应，
    // 不随本次可达探测结果缩短数组，宿主恢复时按旧 qualityIndex 选档不会跳到别的清晰度。
    for (var p = 0; p < proxyQualities.length; p++) {
      var pq = proxyQualities[p];
      var tierQn = pq.qn || (FALLBACK_QN_BASE - p);
      qualities.push(makeQuality(
        playbackId,
        pq.title || (pq.qn ? pq.qn + "p" : "清晰度"),
        tierQn,
        pq.url,
        headers,
        "proxy",
        "qn:" + text(tierQn),
        tierQn
      ));
    }
    var groups = [{
      cdn: "proxy",
      displayName: "Stripchat",
      qualitys: qualities
    }];
    // 代理可用且直连 master 已在并行探测中验证成功时，附带第二 CDN 组，
    // 让宿主的 switchCDN 恢复阶梯有真实可切目标，而不是同 URL 重连。
    if (directState && directState.value && isUsablePlaybackUrl(directState.value.url)) {
      groups.push(buildVerifiedDirectGroup(directState.value, playbackId));
    }
    // 只缓存已验证可达的结果；预算耗尽时的未验证候选不进入缓存。
    if (selected.body) {
      writePlaybackCache(playbackId, groups);
      if (username) writePlaybackCache(username, groups);
    }
    return groups;
  }

  async function buildDirectGroups(streamName, playbackId, username, deadline, prefetched) {
    if (!streamName) fail("INVALID_RESPONSE", "无法获取流名称", { stage: "direct" });
    var masterGroups = buildMasterUrls(streamName);
    // prefetched 可能是已启动的探测任务：直接复用，避免代理失败后再串行等一轮。
    var foundMaster = prefetched === undefined
      ? await findFirstValidMaster(masterGroups.auto.concat(masterGroups.standard), deadline)
      : await prefetched;
    var masterUrl = foundMaster ? foundMaster.url : masterGroups.auto[0];
    var masterText = foundMaster ? foundMaster.body : "";

    var parsed = parseMasterQualities(masterText || "", masterUrl);
    var headers = playbackHeaders();
    var directQualities = [];

    // 直连只有 master 是已验证的，自动档保留 master 作为兜底；
    // 代理路径已经直接返回具体档位的 media playlist，不需要再经过 master。
    directQualities.push(makeQuality(playbackId, "自动", AUTO_QN, masterUrl, headers, "direct", "auto", 0));

    for (var q = 0; q < parsed.length; q++) {
      var item = parsed[q];
      // 过滤明显无效/重复
      if (!item.url) continue;
      var itemQn = item.qn || (FALLBACK_QN_BASE - q);
      directQualities.push(makeQuality(
        playbackId,
        item.title || (item.qn ? item.qn + "p" : "清晰度"),
        itemQn,
        item.url,
        headers,
        "direct",
        "qn:" + text(itemQn),
        itemQn
      ));
    }

    var directGroups = [{
      cdn: "doppiocdn",
      displayName: "Stripchat",
      requestContext: { roomId: playbackId },
      qualitys: directQualities
    }];
    if (foundMaster) {
      writePlaybackCache(playbackId, directGroups);
      if (username) writePlaybackCache(username, directGroups);
    }
    return directGroups;
  }

  async function getPlaybackInternal(payload, force) {
    payload = payload || {};
    var idOrName = payload.roomId || payload.userId || payload.userName || payload.username || "";
    if (!idOrName) fail("INVALID_ARGS", "缺少主播标识", { stage: "playback" });
    notePlaybackRequest();
    var deadline = Date.now() + PLAYBACK_BUDGET_MS;

    // 用户名来源优先级：房间标识本身 > 房间 ID 对应的用户名缓存 > 调用方参数。
    // 有用户名时代理清晰度与 cam 同时开始，但返回只等代理，不再等 cam。
    var rawId = text(idOrName).trim();
    var hintedName = text(payload.userName || payload.username || "").trim();
    if (rawId && !/^\d+$/.test(rawId)) {
      hintedName = rawId;
    } else {
      var knownName = cachedRoomName(rawId);
      if (knownName) hintedName = knownName;
    }
    var numericId = /^\d+$/.test(rawId) ? rawId : "";
    var proxyLookupName = hintedName;

    var camState = { fetched: null, error: null };
    var camTask = fetchCam(
      idOrName,
      deadline,
      hintedName ? PLAYBACK_CAM_FAST_TIMEOUT_MS : PLAYBACK_CAM_TIMEOUT_MS
    ).then(function (fetched) {
      camState.fetched = fetched;
      var info = camInfoFromFetch(fetched, rawId);
      if (info.username) {
        rememberRoomName(info.playbackId, info.username);
        rememberRoomName(info.username, info.username);
        rememberRoomId(info.username, info.playbackId);
      }
      return fetched;
    }).catch(function (error) {
      camState.error = error;
      return null;
    });

    var proxyTask = proxyLookupName
      ? fetchProxyQualities(proxyLookupName, deadline, force)
      : null;

    var info = null;
    var proxyQualities = [];
    var directState = newDirectState(hintedName || numericId);

    if (hintedName) {
      // 用户名已知：代理是主路径，只等清晰度+清单，不等 cam。
      proxyQualities = await proxyTask;
      if (camState.fetched) info = camInfoFromFetch(camState.fetched, rawId);
      if (info) assertPublicCam(info);
      if (proxyQualities.length) {
        var fastId = info ? info.playbackId : (numericId || hintedName);
        var fastName = info ? info.username : hintedName;
        var fastStream = info ? info.streamName : hintedName;
        directState = newDirectState(fastStream);
        var fastGroups = await buildProxyGroups(
          proxyQualities, fastId, fastName, deadline, fastStream, directState
        );
        if (fastGroups) return fastGroups;
      }

      // 代理不可用：这时才需要 cam 提供开播状态、真实用户名和直连流名。
      var fetched = camState.fetched || await camTask;
      if (fetched) {
        info = camInfoFromFetch(fetched, rawId);
        assertPublicCam(info);
        if (info.username && cacheKey(info.username) !== cacheKey(hintedName)) {
          proxyQualities = await fetchProxyQualities(info.username, deadline, force);
          if (proxyQualities.length) {
            directState = newDirectState(info.streamName);
            var retryGroups = await buildProxyGroups(
              proxyQualities, info.playbackId, info.username, deadline, info.streamName, directState
            );
            if (retryGroups) return retryGroups;
          }
        }
      } else {
        // cam 超时不应阻断直连兜底：有用户名时仍可用它拼直连流名。
        info = {
          cam: {}, user: {}, status: "", isLive: true,
          playbackId: numericId || hintedName,
          username: hintedName,
          streamName: hintedName
        };
      }
      var prefetched = directState && directState.streamName === info.streamName && directState.task
        ? directState.task
        : undefined;
      return await buildDirectGroups(info.streamName, info.playbackId, info.username, deadline, prefetched);
    }

    // 没有用户名缓存：cam 必需，拿到真实用户名后再请求代理清晰度。
    var fetchedDirect = await camTask;
    if (!fetchedDirect) {
      if (camState.error) throw camState.error;
      fail("UPSTREAM", "无法获取主播信息", { stage: "playback" });
    }
    info = camInfoFromFetch(fetchedDirect, rawId);
    assertPublicCam(info);
    proxyQualities = await fetchProxyQualities(info.username, deadline, force);

    directState = newDirectState(info.streamName);
    if (proxyQualities.length) {
      var groups = await buildProxyGroups(
        proxyQualities, info.playbackId, info.username, deadline, info.streamName, directState
      );
      if (groups) return groups;
    }
    var directPrefetched = directState && directState.streamName === info.streamName && directState.task
      ? directState.task
      : undefined;
    return await buildDirectGroups(info.streamName, info.playbackId, info.username, deadline, directPrefetched);
  }

  async function getPlayback(payload, options) {
    payload = payload || {};
    var force = !!(options && options.force);
    var roomKey = cacheKey(payload.roomId || payload.userId || payload.userName || payload.username || "");
    if (!roomKey) return await getPlaybackInternal(payload, force);
    // 短期缓存命中时直接返回，重进房间不再重复走 cam/清晰度/清单探测。
    // force 用于刷新恢复：跳过短缓存，重新获取带新签名的地址。
    if (!force) {
      var cached = readPlaybackCache(roomKey);
      if (cached) return cached.groups;
    }
    if (playbackInFlight[roomKey]) return await playbackInFlight[roomKey];
    var task = getPlaybackInternal(payload, force);
    playbackInFlight[roomKey] = task;
    try {
      return await task;
    } finally {
      if (playbackInFlight[roomKey] === task) delete playbackInFlight[roomKey];
    }
  }

  function flattenQualityGroups(groups) {
    var available = [];
    for (var i = 0; i < groups.length; i++) {
      var list = groups[i] && groups[i].qualitys || [];
      for (var j = 0; j < list.length; j++) available.push(list[j]);
    }
    return available;
  }

  // 按当前播放的清晰度排序刷新候选：先同线路同档，再同线路更低档，
  // 最后才允许其他候选。刷新优先保持分辨率、不升档，避免播放中途跳档。
  // failedUrl 是刚失败/待替换的地址，任何情况下都不作为刷新结果返回。
  function orderRefreshCandidates(available, context, quality, failedUrl) {
    var wantedSource = text(context.source);
    var wantedTier = text(context.tier);
    var wantedUrl = text(quality && quality.url);
    var blockedUrl = text(failedUrl).trim();
    var wantedQn = context.resolvedQn !== undefined && context.resolvedQn !== null
      ? Number(context.resolvedQn) || 0
      : effectiveQn(quality);
    var ordered = [];
    function add(item) {
      if (!item || !item.url) return;
      if (blockedUrl && text(item.url) === blockedUrl) return;
      if (ordered.indexOf(item) < 0) ordered.push(item);
    }
    var i;
    // 自动档与所选具体档位可能指向同一清单：优先返回具体档位条目，
    // 让刷新后的 qn/tier 与用户选择保持一致。
    for (i = 0; i < available.length; i++) {
      var exactCtx = available[i].requestContext || {};
      if (wantedUrl && text(available[i].url) === wantedUrl &&
          text(exactCtx.tier) !== "auto") add(available[i]);
    }
    for (i = 0; i < available.length; i++) {
      if (wantedUrl && text(available[i].url) === wantedUrl) add(available[i]);
    }
    if (wantedTier) {
      for (i = 0; i < available.length; i++) {
        var tierCtx = available[i].requestContext || {};
        if (text(tierCtx.tier) === wantedTier &&
            (!wantedSource || text(tierCtx.source) === wantedSource)) add(available[i]);
      }
    }
    if (wantedQn) {
      // 同档先找具体清晰度条目，再退回自动档包装，避免把"自动"标题带回去。
      for (i = 0; i < available.length; i++) {
        var sameCtx = available[i].requestContext || {};
        if (text(sameCtx.tier) !== "auto" &&
            qualityConcreteQn(available[i]) === wantedQn &&
            (!wantedSource || text(sameCtx.source) === wantedSource)) add(available[i]);
      }
      for (i = 0; i < available.length; i++) {
        var autoCtx = available[i].requestContext || {};
        if (text(autoCtx.tier) === "auto" &&
            qualityConcreteQn(available[i]) === wantedQn &&
            (!wantedSource || text(autoCtx.source) === wantedSource)) add(available[i]);
      }
      for (i = 0; i < available.length; i++) {
        var lowerCtx = available[i].requestContext || {};
        var lowerQn = qualityConcreteQn(available[i]);
        if (lowerQn && lowerQn < wantedQn &&
            (!wantedSource || text(lowerCtx.source) === wantedSource)) add(available[i]);
      }
      for (i = 0; i < available.length; i++) {
        var otherQn = qualityConcreteQn(available[i]);
        if (otherQn && otherQn < wantedQn) add(available[i]);
      }
    }
    if (wantedSource) {
      for (i = 0; i < available.length; i++) {
        var sourceCtx = available[i].requestContext || {};
        if (text(sourceCtx.source) === wantedSource) add(available[i]);
      }
    }
    for (i = 0; i < available.length; i++) add(available[i]);
    return ordered;
  }

  // AngelLive 宿主在播放地址失效/需要重连时可调用此钩子。
  // 重新请求主播 cam 与代理签名地址，并优先保持原先播放的线路和清晰度。
  async function refreshPlayback(payload) {
    payload = payload || {};
    var quality = payload.quality || {};
    var context = quality.requestContext || {};
    var roomId = text(payload.roomId || quality.roomId || context.roomId || "").trim();
    if (!roomId) fail("INVALID_ARGS", "刷新播放地址时缺少主播标识", { stage: "refresh" });
    var failedUrl = text(quality.url).trim();

    // 切档/重连时当前地址可能仍然有效：先验证一次清单，可达就直接复用，
    // 避免为了换签名把用户手动选择的高档降成低档。
    if (failedUrl && isUsablePlaybackUrl(failedUrl)) {
      var probeTimeout = boundedTimeout(1500, Date.now() + PLAYBACK_BUDGET_MS);
      var alive = probeTimeout > 0 ? await inspectPlaylist(failedUrl, probeTimeout) : null;
      if (alive) return quality;
    }

    // 缓存里优先复用与失败地址不同的候选；签名仍有效时不必再等一轮网络。
    var cached = readPlaybackCache(roomId);
    if (cached) {
      var cachedCandidates = orderRefreshCandidates(
        flattenQualityGroups(cached.groups), context, quality, failedUrl
      );
      for (var c = 0; c < cachedCandidates.length; c++) {
        if (isUsablePlaybackUrl(cachedCandidates[c].url)) return cachedCandidates[c];
      }
    }

    // 强制绕过播放结果/清晰度缓存，重新获取一批带新签名的地址；
    // 刚确认失败的 URL 继续被排除，不把同一个地址反复交回播放器。
    var groups = await getPlayback({ roomId: roomId }, { force: true });
    var available = flattenQualityGroups(groups);
    if (!available.length) fail("NOT_FOUND", "刷新后没有可用播放地址", { stage: "refresh" });

    var candidates = orderRefreshCandidates(available, context, quality, failedUrl);
    // 刷新本身就是失败恢复路径：确认候选清单可达后再交给播放器。
    var selected = await selectReachableQuality(candidates, Date.now() + PLAYBACK_BUDGET_MS);
    if (selected) return selected.quality;
    for (var a = 0; a < available.length; a++) {
      if (text(available[a].url) !== failedUrl && isUsablePlaybackUrl(available[a].url)) {
        return available[a];
      }
    }
    if (!candidates.length) {
      fail("NOT_FOUND", "刷新后没有新的可用播放地址", { stage: "refresh" });
    }
    return candidates[0];
  }

  globalThis.LiveParsePlugin = {
    apiVersion: 1,
    getCategories: getCategories,
    getRooms: getRooms,
    search: search,
    getRoomDetail: getRoomDetail,
    getLiveState: getLiveState,
    getPlayback: getPlayback,
    refreshPlayback: refreshPlayback
  };
})();
