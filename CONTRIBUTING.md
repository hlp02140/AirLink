# 参与贡献 (Contributing)

欢迎提交 Issue 或 Pull Request 一起完善 **轻传 AirLink**！

## 本地开发环境

- **Windows / 通用服务端与前端**：需要 Node.js 20+（零第三方运行依赖，无需 `npm install` 即可启动）。
- **Android 端**：JDK 17 + Android SDK 34 + Gradle 8.7（或直接使用 Android Studio 打开 `android/` 目录）。

## 常用命令

```bash
# 启动开发模式节点
node server/index.mjs --open

# 启动本地第二测试节点（验证电脑↔电脑互传）
node server/index.mjs --port 52386 --name 测试节点-2 --data-dir .airlink-peer2

# 同步前端静态文件至 Android 工程
node scripts/sync-web.mjs

# 运行全量端到端自动化测试
node tests/e2e.test.mjs

# 打包 Windows 独立软件（输出到 dist/AirLink-Windows/）
node scripts/build-windows.mjs

# 编译 Android 正式版 APK（输出到 dist/轻传-AirLink-Android.apk）
node scripts/build-android.mjs
```

## 提交规范

- 提交代码前请确保 `node tests/e2e.test.mjs` 全部通过。
- 修改 `web/` 下任意前端文件后，请记得运行 `node scripts/sync-web.mjs` 同步至 Android `assets/web/`。
- 请勿将私钥证书（`*.jks` / `*.keystore`）或构建产物（`dist/`）提交至 Git 仓库。
