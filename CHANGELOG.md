# Changelog

## 1.0.0 — 2026-12-05

- 统一宿主错误码：HTTP 状态、网络、解析、参数与非公开房间分别映射为 `AUTH_REQUIRED`/`NOT_FOUND`/`RATE_LIMITED`/`NETWORK`/`TIMEOUT`/`PARSE`/`INVALID_RESPONSE`/`INVALID_ARGS`/`UPSTREAM`，并附带 `stage` 等诊断上下文。
- 兑现播放恢复契约：代理档位列表完整保留，`auto` 固定 index 0、显式档位按 qn 固定映射；代理成功且直连 master 已验证时附带第二 CDN 组；签名档声明 `refreshOnSelect`。
- `refreshPlayback` 先探测当前地址，失效时排除刚失败的 URL，并强制绕过播放/清晰度缓存重新获取签名；同档位返回新地址，不再原样交回死链。
- 缓存改为 256 条按插入顺序淘汰的真 LRU（读命中移到队尾），支持约 130 个收藏房间；cam 请求按房间 ID 去重并发；移除宿主未生效的 `successCacheTTLms`/`failureCacheTTLms`。
- 宿主元数据：列表/详情 `roomId` 只保留数字 ID，`manifest.hostBehavior` 声明 `favoriteIdentityKey=roomId` 与 `supportsLiveEndPolling`；远程索引补齐 7 个品牌图标字段。
- `CHANGELOG.md` 成为版本说明唯一来源，构建只把当前版本条目写入 `manifest.changelog` 与 `plugins.json`；图标、版本、hostBehavior、包内容均在构建时校验。
- zip 使用固定 mtime 与排序文件列表构建，同一源码重复构建 sha256 一致；新增宿主契约测试与构建负向测试，CI 覆盖 Node 18/20/22。

## 0.4.9 — 2026-12-04

- 修复 0.4.8 宿主解码失败：`requestContext.resolvedQn` 由数字改为字符串，符合宿主 `[String:String]` 契约。
- `refreshPlayback` 与刷新候选排序继续按数字读取 `resolvedQn`，播放行为不变。
- 新增 `LiveQualityModel` 宿主契约测试：严格校验 `requestContext`/`headers` 为字符串字典、`qn` 为整数、`playbackHints` 类型，覆盖代理与直连返回路径。

## 0.4.8 — 2026-12-03

- 自动档稳定性优先：无测速数据时最多约 720p，不再默认最高档。
- 起播阶段不再启动分片测速；详情预热在播放开始后立即停止剩余探测。
- 连续采样两个 64KB 分片取较差值；常规档安全系数 0.6、最高档 0.5。
- 新增 5 分钟房间档位记忆，自动档记录实际 `resolvedQn`，刷新保持同档、优先降档。
- 播放缓存不再被后台测速结果改写；清单慢/采样接近超时按弱网降档；保留 5 秒预算、20 秒缓存、手动档位、代理失败直连回退。
