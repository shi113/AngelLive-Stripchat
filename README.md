# AngelLive-Stripchat

一个在 AngelLive 上播放 Stripchat 直播的插件。主播列表、搜索、详情、直播状态与 HLS 播放均通过 AngelLive 插件接口提供。

订阅地址：https://ghfast.top/https://raw.githubusercontent.com/shi113/AngelLive-Plugins/main/plugins.json

## 目录结构

- `src/`：插件源码（`index.js`、`manifest.json`、`README.md`、`assets/`），是唯一需要修改的源码目录。
- `test/`：基于 Node.js 内置测试运行器的离线测试，使用模拟 `Host` 覆盖列表、详情、播放、刷新与错误路径。
- `scripts/build.mjs`：打包 `src/` 为发布 zip，同步 `plugins.json` 的版本、changelog、sha256 与下载地址，并校验包内容。
- `stripchat-angellive-plugin-<version>.zip`：由构建脚本生成的发布包，供 AngelLive 安装/更新。
- `plugins.json`：插件订阅索引。

## 开发与验证

需要 Node.js 18+，以及 `zip`、`unzip` 命令。

```bash
npm test          # 运行离线测试
npm run build     # 生成发布 zip 并更新 plugins.json/package.json
npm run check     # 校验现有 zip 与 src、plugins.json 的版本和 sha256 是否一致
```

测试不会访问 Stripchat 或解析代理；真实网络行为仍需在 AngelLive 宿主中验证。

## 发布流程

1. 修改 `src/` 下的源码。
2. 更新 `src/manifest.json` 的 `version` 和 `changelog`。
3. 执行 `npm test && npm run build`。
4. 提交 `src/`、新生成的 zip 和 `plugins.json`（旧版本 zip 按仓库惯例删除）。
5. 如果订阅入口仍指向 `shi113/AngelLive-Plugins`，需同步该仓库的 `plugins.json`（内容与本仓库一致）。

构建脚本会拒绝版本、changelog 或 sha256 不一致的索引，避免发布包和订阅信息漂移。

## 安全与隐私

- 播放优先经过第三方解析代理 `liveparse.carsonn.works`，会向该服务发送主播用户名并获取带签名的播放清单；代理不可用时才回退到 Doppiocdn 直连 HLS。
- 插件不读取、不保存用户账号、Cookie 或播放历史。
- 如不希望依赖第三方代理，可移除 `src/index.js` 中的代理分支并自行确认直连 HLS 在当前网络和宿主版本下可用。

## 免责声明

本项目仅用于学习交流编程技术。请遵守所在地区法律法规及目标平台的服务条款；使用者应自行承担相关责任。
