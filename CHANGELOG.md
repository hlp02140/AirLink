# 更新日志 (Changelog)

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/) 规范。

## [v1.3.0] - 2026-12-08

### 修复
- 修复设备重装或凭证失效后，侧栏仍显示「已配对」但无线文件报 `401 未授权访问` 且残留上台设备目录列表的问题；自动清理失效令牌并引导一键重新配对。
- 修复安卓 WebView 点击 GitHub 等外部链接时在内置视图跳转的问题，现自动交由系统浏览器打开。

### 新增
- 配对设备管理新增 **「彻底删除并解除双向配对」**（`POST /api/v1/pair/unpair`），同步清除双方互信凭证，彻底删除后即使连接同一台设备也必须重新配对。
- Windows 与 Android 双端统一在侧栏与「设置与权限 -> 关于」展示当前版本号（`v1.3.0`）与 GitHub 开源仓库地址。
- 补齐开源规范文档（`LICENSE`、`CHANGELOG.md`、`CONTRIBUTING.md`、Issue 模板与 CI 工作流）。

## [v1.2.0] - 2026-12-08

### 修复
- 重写 Windows 一键挂载为直接调用 `net.exe`，彻底解决 PowerShell 转义导致的「系统错误 67」问题；同步修复 Android 端 WebDAV 标准 `GMT` 日期格式、绝对 URI 解析与 `Desktop.ini` 404 响应。
- 补齐 `favicon.ico`、`favicon.svg`、`manifest.json` 及 Android 全分辨率 `mipmap` 方形/圆形图标，解决窗口标题栏与任务栏显示默认地球图标的问题。

### 新增
- 启用基于硬件特征的稳定设备 ID（Windows `MachineGuid` / Android `ANDROID_ID`）与同名设备自动去重合并。
- 双端新增「设备管理」入口与一键清理离线设备功能。

## [v1.1.0] - 2026-12-08

### 新增
- Windows 与 Android 双端补齐 WebDAV Class-2 兼容，支持一键映射网络磁盘。
- 新增图片/视频封面缩略图（Android 端硬件缩略图与磁盘缓存）、沉浸式全屏看图/播放以及纯离线 `.docx/.xlsx/.pptx/.csv` 文档预览。
- 新增独立「收发文件」导航窗口与分栏式实时传输队列（已发送/已接收），支持预览与打开文件所在位置。
- 支持 Windows 鼠标侧键前进/后退导航与 Android 系统返回键逐级回退，并补充局域网/热点 0 流量说明。

### 修复
- 修复 Windows 中文路径选择器的 GBK 乱码问题，改用 UTF-8 Base64 与 Unicode 资源管理器定位。
- 修复手机窄屏下「清空记录」按钮偏移问题。

## [v1.0.0] - 2026-12-08

- 首个完整版本发布：支持 Windows ↔ Android / Android ↔ Android / Windows ↔ Windows 全对等局域网与无网热点原样无损互传（SHA-256 校验）、双向无线文件管理与首次安全配对。
