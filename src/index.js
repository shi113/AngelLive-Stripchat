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
  var SEGMENT_PROBE_BYTES = 32768;
  var SLOW_PLAYLIST_MS = 1000;
  var BANDWIDTH_SAFETY_RATIO = 0.65;
  var CONSERVATIVE_KBPS = 2000;
  // 起播总预算：超过后返回当前最优候选，不再继续等待剩余探测。
  var PLAYBACK_BUDGET_MS = 5000;
  var PLAYBACK_CAM_TIMEOUT_MS = 3000;
  var PLAYBACK_CAM_FAST_TIMEOUT_MS = 1500;
  var PLAYBACK_CACHE_TTL_MS = 20000;
  var REFRESH_FAST_WINDOW_MS = 5000;
  var CAM_CACHE_TTL_MS = 30000;
  var ROOM_NAME_TTL_MS = 300000;
  var QUALITIES_CACHE_TTL_MS = 15000;
  var MEASUREMENT_CACHE_TTL_MS = 60000;
  var CACHE_LIMIT = 64;
  var UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
  var HLS_HOSTS = ["doppiocdn.com", "doppiocdn.net", "doppiocdn.org"];
  // 0.3.2: 播放改走作者的解析代理（liveparse.carsonn.works），由代理解密
  // Mouflon 分片地址并返回带签名的干净清单；直连 HLS 仅作回退。
  var PROXY_BASE = "https://liveparse.carsonn.works/stripchatparse";
  // 同一房间的并发播放请求共享一次取流结果，避免反复请求代理/CDN。
  var playbackInFlight = Object.create(null);
  // 短期结果缓存：重进房间/刷新时直接复用，避免重复走 cam、清晰度和清单探测。
  var playbackCache = Object.create(null);
  var camCache = Object.create(null);
  var roomNameCache = Object.create(null);
  var qualitiesCache = Object.create(null);
  var measurementCache = Object.create(null);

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

  function cacheKey(v) { return text(v).trim().toLowerCase(); }

  function cloneValue(value) {
    if (value === null || value === undefined) return value;
    try { return JSON.parse(JSON.stringify(value)); }
    catch (e) { return value; }
  }

  function pruneCache(map) {
    var keys = Object.keys(map);
    if (keys.length <= CACHE_LIMIT) return;
    var now = Date.now();
    for (var i = 0; i < keys.length; i++) {
      if (map[keys[i]] && map[keys[i]].expiresAt <= now) delete map[keys[i]];
    }
    keys = Object.keys(map);
    while (keys.length > CACHE_LIMIT) delete map[keys.shift()];
  }

  function readCache(map, key) {
    var entry = map[cacheKey(key)];
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      delete map[cacheKey(key)];
      return null;
    }
    return entry.value;
  }

  function writeCache(map, key, value, ttlMs) {
    var normalized = cacheKey(key);
    if (!normalized) return;
    var now = Date.now();
    map[normalized] = { value: value, createdAt: now, expiresAt: now + ttlMs };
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

  function readPlaybackCache(key) {
    var entry = playbackCache[cacheKey(key)];
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      delete playbackCache[cacheKey(key)];
      return null;
    }
    var groups = entry.value || [];
    for (var i = 0; i < groups.length; i++) {
      var list = groups[i] && groups[i].qualitys || [];
      for (var j = 0; j < list.length; j++) {
        if (!isUsablePlaybackUrl(list[j].url)) return null;
      }
    }
    return { groups: cloneValue(groups), createdAt: entry.createdAt };
  }

  function writePlaybackCache(key, groups) {
    if (!groups || !groups.length) return;
    var value = cloneValue(groups);
    var normalized = cacheKey(key);
    if (!normalized) return;
    var now = Date.now();
    playbackCache[normalized] = { value: value, createdAt: now, expiresAt: now + PLAYBACK_CACHE_TTL_MS };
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
    writeCache(qualitiesCache, username, cloneValue(list), QUALITIES_CACHE_TTL_MS);
  }

  function measurementCacheKey(roomId, quality) {
    return cacheKey(roomId) + "|qn:" + effectiveQn(quality);
  }

  function readMeasurementCache(key) {
    return readCache(measurementCache, key);
  }

  function writeMeasurementCache(key, sample) {
    if (!sample) return;
    var value = { elapsedMs: Math.max(1, Number(sample.elapsedMs) || 1) };
    if (sample.kbps) value.kbps = sample.kbps;
    writeCache(measurementCache, key, value, MEASUREMENT_CACHE_TTL_MS);
  }

  function scheduleMeasurement(key, selected) {
    measurePlaybackThroughput(selected).then(function (sample) {
      writeMeasurementCache(key, sample);
    }).catch(function () {});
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

  async function requestJSON(url, timeoutMs) {
    var requestTimeout = timeoutMs === undefined ? 15000 : Number(timeoutMs);
    if (!(requestTimeout > 0)) throw new Error("播放解析超时");
    var response = await Host.http.request({
      url: url,
      method: "GET",
      timeoutMs: requestTimeout,
      successCacheTTLms: 10000,
      failureCacheTTLms: 2000,
      headers: {
        "Accept": "application/json, text/plain, */*",
        "Referer": REFERER,
        "Origin": "https://stripchat.com",
        "X-Requested-With": "XMLHttpRequest",
        "User-Agent": UA
      }
    });
    var status = Number(response && response.status || 0);
    var body = response && response.bodyText;
    if (status < 200 || status >= 300) {
      throw new Error("Stripchat API 请求失败（HTTP " + status + "）");
    }
    if (typeof body !== "string" || !body.length) {
      throw new Error("Stripchat API 返回空数据");
    }
    try { return JSON.parse(body); }
    catch (e) { throw new Error("Stripchat API 返回格式无法识别"); }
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
      userId: id,
      roomId: id || username,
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
      out.push(room);
    }
    return out;
  }

  async function resolveUserId(idOrName, deadline) {
    var s = text(idOrName).trim();
    if (!s) throw new Error("缺少主播标识");
    if (/^\d+$/.test(s)) return s;
    var data = await requestJSON(API + "/users/user-ids/" + queryEncode(s), boundedTimeout(15000, deadline));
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

  async function fetchCam(idOrName, deadline, timeoutCap) {
    var key = cacheKey(idOrName);
    var cached = readCache(camCache, key);
    if (cached) return cloneValue(cached);
    var fetchDeadline = deadline;
    if (timeoutCap) {
      var capDeadline = Date.now() + timeoutCap;
      fetchDeadline = deadline ? Math.min(deadline, capDeadline) : capDeadline;
    }
    var id = await resolveUserId(idOrName, fetchDeadline);
    var data = await requestJSON(
      API + "/v2/models/" + queryEncode(id) + "/cam",
      boundedTimeout(15000, fetchDeadline)
    );
    var result = { id: id, data: data };
    writeCache(camCache, key, cloneValue(result), CAM_CACHE_TTL_MS);
    writeCache(camCache, id, cloneValue(result), CAM_CACHE_TTL_MS);
    return result;
  }

  function extractUser(camData) {
    var root = camData || {};
    var userWrap = root.user || {};
    var user = userWrap.user || userWrap;
    return user || {};
  }

  async function getModelDetail(idOrName) {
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
    room.userId = text(model.id);
    room.roomId = text(model.id);
    rememberRoomName(room.roomId, room.userName);
    rememberRoomName(room.userName, room.userName);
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

  function unverifiedTop(qualities) {
    return { quality: qualities[0], body: "", elapsedMs: 0, timedOut: true };
  }

  // 先探测最高档；命中时只发一个请求。最高档失败后再并发探测其余档位，
  // 取最先成功的档位，而不是按数组顺序等待最慢的超时。
  // 总预算耗尽时直接返回最高档作为候选，交给播放器先尝试连接。
  async function selectReachableQuality(qualities, deadline) {
    var unique = [];
    var seen = Object.create(null);
    for (var u = 0; u < qualities.length; u++) {
      var candidate = qualities[u];
      if (!candidate || !candidate.url || seen[candidate.url]) continue;
      seen[candidate.url] = true;
      unique.push(candidate);
    }
    if (!unique.length) return null;
    var firstTimeout = boundedTimeout(PROXY_PROBE_TIMEOUT_MS, deadline);
    if (firstTimeout <= 0) return unverifiedTop(unique);
    var first = await inspectPlaylist(unique[0].url, firstTimeout);
    if (first) return { quality: unique[0], body: first.body, elapsedMs: first.elapsedMs };
    if (boundedTimeout(PROXY_PROBE_TIMEOUT_MS, deadline) <= 0) return unverifiedTop(unique);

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
      pending = pending.filter(function (item) { return item.index !== settled.index; });
      if (boundedTimeout(PROXY_PROBE_TIMEOUT_MS, deadline) <= 0) break;
    }
    if (boundedTimeout(PROXY_PROBE_TIMEOUT_MS, deadline) <= 0) return unverifiedTop(unique);
    return null;
  }

  function firstMediaSegment(playlistText, playlistUrl) {
    if (!playlistText) return "";
    var lines = text(playlistText).replace(/^\uFEFF/, "").split(/\r?\n/);
    var expectSegment = false;
    for (var i = 0; i < lines.length; i++) {
      var line = text(lines[i]).trim();
      if (!line) continue;
      if (line.indexOf("#EXTINF:") === 0) { expectSegment = true; continue; }
      if (line.charAt(0) === "#") continue;
      if (expectSegment) return resolvePlaylistUrl(playlistUrl, line);
    }
    return "";
  }

  function base64ByteLength(value) {
    if (typeof value !== "string" || !value.length) return 0;
    var padding = 0;
    if (value.charAt(value.length - 1) === "=") padding++;
    if (value.length > 1 && value.charAt(value.length - 2) === "=") padding++;
    return Math.floor(value.length * 3 / 4) - padding;
  }

  // 只拉取首个分片的 32KB，用实际耗时估算可持续吞吐；
  // 用 Range 限制探测流量，避免为了测速把整段视频先下载一遍。
  async function requestSegmentSample(url) {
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
        "Range": "bytes=0-" + (SEGMENT_PROBE_BYTES - 1),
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

  async function measurePlaybackThroughput(selected) {
    var segmentUrl = firstMediaSegment(selected.body, selected.quality.url);
    if (!segmentUrl) return null;
    var started = Date.now();
    try {
      var sample = await requestSegmentSample(segmentUrl);
      if (sample) return sample;
      return { elapsedMs: Math.max(1, Date.now() - started) };
    } catch (e) {
      return { elapsedMs: Math.max(1, Date.now() - started) };
    }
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

  // 预留 35% 波动余量，选满足估算码率的最高档；全都超预算时退回最低档。
  function chooseSustainableQuality(qualities, startIndex, measurement) {
    var budget = measurement.kbps * BANDWIDTH_SAFETY_RATIO;
    for (var i = startIndex; i < qualities.length; i++) {
      if (estimateBitrateKbps(qualities[i]) <= budget) return qualities[i];
    }
    return qualities[qualities.length - 1];
  }

  function chooseConservativeQuality(qualities, startIndex) {
    for (var i = startIndex; i < qualities.length; i++) {
      if (estimateBitrateKbps(qualities[i]) <= CONSERVATIVE_KBPS) return qualities[i];
    }
    return qualities[qualities.length - 1];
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
      var data = await requestJSON(url);
      var rooms = dedupeRooms(unwrapModels(data));
      if (rooms.length) return rooms;
    } catch (e) {}

    var url2 = API + "/v2/models?limit=" + PAGE_SIZE + "&offset=" + offset +
      "&primaryTag=" + queryEncode(category) + "&device=desktop";
    var data2 = await requestJSON(url2);
    return dedupeRooms(unwrapModels(data2));
  }

  async function search(payload) {
    payload = payload || {};
    var keyword = text(payload.keyword || payload.query || payload.searchText || "").trim();
    if (!keyword) return [];
    try {
      var url = API + "/v4/models/search/suggestion?query=" + queryEncode(keyword) +
        "&limit=40&primaryTag=girls";
      var data = await requestJSON(url);
      var rooms = dedupeRooms(unwrapModels(data));
      if (rooms.length) return rooms;
    } catch (e) {}
    try {
      var detail = await getModelDetail(keyword);
      if (detail && detail.userName) return [detail];
    } catch (e2) {}
    return [];
  }

  async function getRoomDetail(payload) {
    payload = payload || {};
    var idOrName = payload.roomId || payload.userId || payload.userName || payload.username || "";
    if (!idOrName) throw new Error("缺少主播标识");
    return await getModelDetail(idOrName);
  }

  async function getLiveState(payload) {
    var room = await getRoomDetail(payload || {});
    return { liveState: room.liveState, room: room };
  }

  function proxyQualitiesUrl(username) {
    return PROXY_BASE + "/qualities?room=" + encodeURIComponent(text(username));
  }

  // 只接受代理返回的带签名清单地址（/playlist? + exp + sig）
  function isSignedProxyPlaylistUrl(url) {
    var value = text(url).trim();
    if (value.indexOf(PROXY_BASE + "/playlist?") !== 0 || !/[?&]sig=[^&]+/.test(value)) return false;
    var match = value.match(/[?&]exp=(\d+)/);
    if (!match) return false;
    var expires = Number(match[1]);
    // 兼容秒/毫秒时间戳；给播放器留出少量启动余量。
    var now = Date.now();
    if (expires < 1000000000000) expires *= 1000;
    return isFinite(expires) && expires > now + 5000;
  }

  async function requestProxyJSON(url, username, timeoutMs) {
    var requestTimeout = timeoutMs === undefined ? 4000 : Number(timeoutMs);
    if (!(requestTimeout > 0)) throw new Error("播放解析超时");
    var response = await Host.http.request({
      url: url,
      method: "GET",
      // 签名清单有有效期，不能长时间复用 Host 缓存中的旧响应。
      timeoutMs: requestTimeout,
      successCacheTTLms: 0,
      failureCacheTTLms: 500,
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
  async function fetchProxyQualities(username, deadline) {
    var cached = readQualitiesCache(username);
    if (cached) return cached;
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

  // 0.3.1 已验证的 LiveQualityModel 形态，保持不变
  function makeQuality(roomId, title, qn, url, headers, source, tier) {
    return {
      roomId: text(roomId),
      title: title,
      qn: qn,
      url: url,
      liveCodeType: "m3u8",
      liveType: "stripchat",
      userAgent: UA,
      headers: headers,
      // refreshPlayback 用稳定标识找回用户原先选择的线路/清晰度。
      requestContext: {
        roomId: text(roomId),
        source: text(source),
        tier: text(tier)
      },
      playbackHints: {
        streamFormat: "hlsLive",
        latencyMode: "standard",
        isLive: true
      }
    };
  }

  async function getPlaybackInternal(payload) {
    payload = payload || {};
    var idOrName = payload.roomId || payload.userId || payload.userName || payload.username || "";
    if (!idOrName) Host.raise("UPSTREAM", "缺少主播标识");
    var deadline = Date.now() + PLAYBACK_BUDGET_MS;

    // 用户名来源优先级：调用方参数 > 房间 ID 对应的用户名缓存。
    // 有用户名时，代理清晰度请求与 cam 请求并行，起播少等一次串行往返。
    var hintedName = text(payload.userName || payload.username || "").trim();
    if (!hintedName) {
      var rawId = text(idOrName).trim();
      if (rawId && !/^\d+$/.test(rawId)) hintedName = rawId;
      else hintedName = cachedRoomName(rawId);
    }
    var proxyTask = hintedName ? fetchProxyQualities(hintedName, deadline) : null;

    var fetched = null;
    var camError = null;
    try {
      // 已有用户名时 cam 只用于确认开播状态，最多等 1.5 秒；
      // 代理清晰度通常已经先返回，不能继续把起播卡在 cam 上。
      fetched = await fetchCam(
        idOrName,
        deadline,
        hintedName ? PLAYBACK_CAM_FAST_TIMEOUT_MS : PLAYBACK_CAM_TIMEOUT_MS
      );
    } catch (e) {
      camError = e;
    }

    var cam = {};
    var user = {};
    var playbackId = text(idOrName);
    var username = hintedName;
    var streamName = "";
    if (fetched) {
      cam = (fetched.data && fetched.data.cam) || {};
      user = extractUser(fetched.data);
      var status = normalizeStatus(first(user, ["status"], ""));
      var isLive = first(user, ["isLive"], first(cam, ["isCamActive", "isCamAvailable"], false));
      streamName = text(first(cam, ["streamName"], fetched.id));
      username = text(first(user, ["username"], "")) || username;
      playbackId = text(fetched.id) || playbackId;

      if (status && status !== "public" && status !== "groupshow") {
        Host.raise("UPSTREAM", "主播当前不在公开直播（状态: " + status + "）");
      }
      if (isFalseFlag(isLive)) {
        Host.raise("UPSTREAM", "主播未开播");
      }
      rememberRoomName(playbackId, username);
      rememberRoomName(username, username);
    } else if (!hintedName) {
      // 没有用户名缓存时 cam 是必需信息，失败后不再空等其它探测。
      throw camError || new Error("无法获取主播信息");
    }

    if (!username) username = text(idOrName);
    if (!streamName) streamName = username;
    if (!streamName) Host.raise("UPSTREAM", "无法获取流名称");

    var headers = {
      referer: REFERER,
      origin: "https://stripchat.com",
      "user-agent": UA
    };

    // 0.3.2: 优先走代理播放 —— 代理已解密 Mouflon，返回带签名的干净清单
    var proxyQualities = [];
    if (proxyTask) proxyQualities = await proxyTask;
    else if (username) proxyQualities = await fetchProxyQualities(username, deadline);
    if (fetched && hintedName && username && username.toLowerCase() !== hintedName.toLowerCase()) {
      proxyQualities = await fetchProxyQualities(username, deadline);
    }

    if (proxyQualities.length) {
      var selected = await selectReachableQuality(proxyQualities, deadline);
      if (selected) {
        var bestProxy = selected.quality;
        var bestIndex = proxyQualities.indexOf(bestProxy);
        var playQuality = bestProxy;
        // 只有拿到清单正文才需要选档；预算耗尽时的未验证候选直接先交给播放器。
        if (selected.body) {
          if (selected.elapsedMs >= SLOW_PLAYLIST_MS) {
            // 清单本身已经慢，直接降档，不再追加测速。
            playQuality = chooseConservativeQuality(proxyQualities, bestIndex);
          } else {
            var mKey = measurementCacheKey(playbackId, bestProxy);
            var cachedMeasurement = readMeasurementCache(mKey);
            if (cachedMeasurement) {
              // 首次起播不等待测速；重进/刷新时复用之前的测速结果降档。
              if (cachedMeasurement.kbps) {
                playQuality = chooseSustainableQuality(proxyQualities, bestIndex, cachedMeasurement);
              } else if (cachedMeasurement.elapsedMs >= SEGMENT_PROBE_TIMEOUT_MS * 0.8) {
                playQuality = chooseConservativeQuality(proxyQualities, bestIndex);
              }
            } else if (shouldMeasurePlayback(bestProxy) &&
                       boundedTimeout(SEGMENT_PROBE_TIMEOUT_MS, deadline) > 200) {
              // 后台测速，不阻塞本次返回；结果供短时间内的刷新/重进复用。
              scheduleMeasurement(mKey, selected);
            }
          }
        }
        var qualities = [];
        // 0.3.3: 自动档直接走可达的代理清单，不再经过 master
        // （master 多一跳，直播分片 2 秒一滑，播放器拿到第一片时已过期，卡在「正在连接」）
        qualities.push(makeQuality(playbackId, "自动", AUTO_QN, playQuality.url, headers, "proxy", "auto"));
        // 只保留首个可达档位及其后的档位，避免把已确认失效的更高档继续展示。
        for (var p = bestIndex; p < proxyQualities.length; p++) {
          var pq = proxyQualities[p];
          qualities.push(makeQuality(
            playbackId,
            pq.title || (pq.qn ? pq.qn + "p" : "清晰度"),
            pq.qn || (FALLBACK_QN_BASE - p),
            pq.url,
            headers,
            "proxy",
            "qn:" + text(pq.qn || (FALLBACK_QN_BASE - p))
          ));
        }
        var groups = [{
          cdn: "proxy",
          displayName: "Stripchat",
          qualitys: qualities
        }];
        // 只缓存已验证可达的结果；预算耗尽时的未验证候选不进入缓存。
        if (selected.body) {
          writePlaybackCache(playbackId, groups);
          writePlaybackCache(username, groups);
        }
        return groups;
      }
    }

    // 代理无可用清晰度或清单全部不可达时，回退直连 HLS。
    // auto 与 standard 一次性并发探测，失败路径不再串行等待两组超时。
    var masterGroups = buildMasterUrls(streamName);
    var foundMaster = await findFirstValidMaster(masterGroups.auto.concat(masterGroups.standard), deadline);
    var masterUrl = foundMaster ? foundMaster.url : masterGroups.auto[0];
    var masterText = foundMaster ? foundMaster.body : "";

    var parsed = parseMasterQualities(masterText || "", masterUrl);
    var directQualities = [];

    // 自动档（master）
    directQualities.push(makeQuality(playbackId, "自动", AUTO_QN, masterUrl, headers, "direct", "auto"));

    for (var q = 0; q < parsed.length; q++) {
      var item = parsed[q];
      // 过滤明显无效/重复
      if (!item.url) continue;
      directQualities.push(makeQuality(
        playbackId,
        item.title || (item.qn ? item.qn + "p" : "清晰度"),
        item.qn || (FALLBACK_QN_BASE - q),
        item.url,
        headers,
        "direct",
        "qn:" + text(item.qn || (FALLBACK_QN_BASE - q))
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
      writePlaybackCache(username, directGroups);
    }
    return directGroups;
  }

  async function getPlayback(payload) {
    payload = payload || {};
    var roomKey = cacheKey(payload.roomId || payload.userId || payload.userName || payload.username || "");
    if (!roomKey) return await getPlaybackInternal(payload);
    // 短期缓存命中时直接返回，重进房间不再重复走 cam/清晰度/清单探测。
    var cached = readPlaybackCache(roomKey);
    if (cached) return cached.groups;
    if (playbackInFlight[roomKey]) return await playbackInFlight[roomKey];
    var task = getPlaybackInternal(payload);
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

  // 按用户原先选择排序刷新候选：同线路同档位优先，其次同 qn，再同线路，最后兜底。
  function orderRefreshCandidates(available, context, quality) {
    var wantedSource = text(context.source);
    var wantedTier = text(context.tier);
    var wantedQn = Number(quality.qn) || 0;
    var ordered = [];
    function add(item) {
      if (item && item.url && ordered.indexOf(item) < 0) ordered.push(item);
    }
    var i;
    for (i = 0; i < available.length; i++) {
      var next = available[i].requestContext || {};
      if (wantedTier && text(next.tier) === wantedTier &&
          (!wantedSource || text(next.source) === wantedSource)) add(available[i]);
    }
    if (wantedQn) {
      for (i = 0; i < available.length; i++) {
        if (Number(available[i].qn) === wantedQn) add(available[i]);
      }
    }
    if (wantedSource) {
      for (i = 0; i < available.length; i++) {
        var ctx = available[i].requestContext || {};
        if (text(ctx.source) === wantedSource) add(available[i]);
      }
    }
    for (i = 0; i < available.length; i++) add(available[i]);
    return ordered;
  }

  // AngelLive 宿主在播放地址失效/需要重连时可调用此钩子。
  // 重新请求主播 cam 与代理签名地址，并优先返回原先选中的线路和清晰度。
  async function refreshPlayback(payload) {
    payload = payload || {};
    var quality = payload.quality || {};
    var context = quality.requestContext || {};
    var roomId = text(payload.roomId || quality.roomId || context.roomId || "").trim();
    if (!roomId) Host.raise("UPSTREAM", "刷新播放地址时缺少主播标识");

    // 刚解析完的地址仍在短缓存内：直接返回原选择，避免重连/重进时再等网络。
    var cached = readPlaybackCache(roomId);
    if (cached && Date.now() - cached.createdAt <= REFRESH_FAST_WINDOW_MS) {
      var cachedCandidates = orderRefreshCandidates(flattenQualityGroups(cached.groups), context, quality);
      for (var c = 0; c < cachedCandidates.length; c++) {
        if (isUsablePlaybackUrl(cachedCandidates[c].url)) return cachedCandidates[c];
      }
    }

    var groups = await getPlayback({ roomId: roomId });
    var available = flattenQualityGroups(groups);
    if (!available.length) Host.raise("UPSTREAM", "刷新后没有可用播放地址");

    var candidates = orderRefreshCandidates(available, context, quality);
    // 刷新本身就是失败恢复路径：确认候选清单可达后再交给播放器，
    // 避免把同一个已失效地址反复返回给它。
    var selected = await selectReachableQuality(candidates, Date.now() + PLAYBACK_BUDGET_MS);
    return selected ? selected.quality : (candidates[0] || available[0]);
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
