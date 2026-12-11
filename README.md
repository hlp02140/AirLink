<div align="center">

# 轻传 AirLink

**轻量化、零压缩、全对等的跨平台局域网与无网热点无损互传 & 无线文件管理软件**

[![Release](https://img.shields.io/github/v/release/hlp02140/AirLink?style=flat-square&color=111827)](https://github.com/hlp02140/AirLink/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-2563eb.svg?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Android-059669.svg?style=flat-square)](https://github.com/hlp02140/AirLink/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/hlp02140/AirLink/build-android.yml?style=flat-square&label=CI)](https://github.com/hlp02140/AirLink/actions)

</div>

---

## 核心特性

- **全对等互通**：支持 **Windows ↔ Android**、**Android ↔ Android**、**Windows ↔ Windows** 任意双向无损互传与无线文件管理。
- **双模式 0 流量直连**：
  - **同局域网模式**：同一 Wi-Fi / 有线局域网下 UDP 广播自动发现，纯内网点对点直传，**0 流量消耗**。
  - **无网热点直连模式**：户外或无路由器时，手机或电脑开热点即可组成私有局域网，支持生成离线 **Wi-Fi 热点二维码** 与网关自动探测，**关闭手机移动数据同样 0 蜂窝流量**。
- **100% 原样无损不压缩**：纯二进制字节流传输（`Content-Encoding: identity`），保留原文件修改时间，自动执行 **SHA-256 逐比特完整性校验**，支持多文件及整个文件夹保留目录层级传输。
- **手机已安装应用直传 & Android 系统分享菜单**：手机端在「无损互传」与「传输助手」中均支持可视化多选已安装应用（含真实图标、体积、Split-APK 自动打包 `.apks`）一键无损发送，电脑端亦可远程提取手机应用；在手机任意软件点击分享均可快捷跳转至「轻传 AirLink」。
- **类微信「传输助手」多对话空间与原生剪贴板**：支持新建/重命名/批量彻底删除多个独立对话框，每个对话框对应独立文件夹（完整保存原样文件与 `聊天记录.txt`），像聊天一样发送文字、图片、视频、音频、压缩包、安装包，并支持 Windows/Android 原生系统剪贴板读取与 `Ctrl+V` 粘贴直发。
- **双向无线文件管理 + Windows 挂载网络磁盘**：
  - 电脑与手机互相浏览、显示图片/视频真实封面缩略图、沉浸全屏看图/播放视频、纯离线预览 **`.docx` / `.xlsx` / `.pptx` / `.csv` / `.pdf`** 与在线编辑文本、上传、新建文件夹、重命名与删除。
  - 内置标准 **WebDAV Class-2** 服务，Windows 端支持 **一键在「此电脑」挂载为本地盘符**（像插数据线一样操作手机文件）。
- **安全配对与彻底解绑**：
  - 首次连接支持 6 位配对码、二维码扫码或对方屏幕实时弹窗授权（允许读写 / 仅只读 / 拒绝），并采用硬件稳定设备 ID 自动去重。
  - 支持在「设备管理」中 **彻底删除并解除双向配对**，清除双方互信凭证后，即使同一台设备再次连接也必须重新验证配对。
- **极简美观与顺手交互**：纯净浅色 + 一键深色双主题、独立「收发文件」与分栏式队列、Windows 鼠标侧键前进/后退、Android 系统返回键逐级回退。

---

## 下载与安装

前往 [**Releases 页面**](https://github.com/hlp02140/AirLink/releases/latest) 直接下载成品：

| 平台 | 文件 | 说明 |
| :--- | :--- | :--- |
| **Windows 10 / 11 (x64)** | `轻传-AirLink-Windows-x64.zip` | 解压后双击 **`轻传 AirLink.exe`** 即可运行（内置独立引擎，无需安装 Node.js，无黑窗，常驻系统托盘） |
| **Android 8.0+** | `轻传-AirLink-Android.apk` | 约 2.5 MB 原生客户端，安装后按提示授予「所有文件访问权限」即可实现全对等互传与无线文件管理 |

> **免装 App 尝鲜**：电脑端启动后切换到「连接与热点」，用任意手机扫码即可在浏览器中直接向电脑无损互传与管理电脑文件；若需**电脑直接浏览/挂载手机文件**以及**两台手机互通**，请安装 Android APK。

---

## 使用说明

1. **同局域网模式**：两台设备接入同一 Wi-Fi 或局域网，同时打开轻传，左侧自动发现对方设备，点击配对即可使用。
2. **无网热点直连模式**：任意一端切换到「热点直连」开启手机或电脑热点，另一端连入该热点后点击「自动探测热点主机与设备」即可秒连。
3. **Windows 一键挂载手机盘符**：在「无线文件」页签点击 **「挂载为网络磁盘」->「一键在『此电脑』挂载并打开」**，即可自动分配盘符并在资源管理器中访问。
   > 注：Windows 系统自带 WebDAV 服务默认单文件传输上限约 50 MB，大体积视频或原图推荐直接在轻传内置「无线文件」或「无损互传」中满速传输（无大小限制）。

---

## 项目结构

```text
AirLink/
├── server/                 # Windows/Node.js 零依赖对等核心引擎（HTTP / WebDAV / UDP / 离线文档解析）
├── web/                    # 双端共享的离线极简响应式 Web UI（含离线 SHA-256 与二维码编码器）
├── windows/                # 原生 C# Windows 无黑窗桌面托盘宿主（AirLinkApp.cs）
├── android/                # 原生 Kotlin Android 客户端工程（流式 HTTP/WebDAV/UDP、硬件缩略图、全屏 WebView）
├── scripts/                # 图标生成、前端资源同步、Windows SEA 打包与 Android 签名打包脚本
├── tests/                  # 双节点端到端自动化测试套件（e2e.test.mjs）
└── .github/                # GitHub Actions CI 工作流与 Issue 模板
```

---

## 从源码运行与构建

```bash
# 1. 启动 Windows 开发模式（需要 Node.js 20+，无需 npm install）
node server/index.mjs --open

# 2. 运行端到端自动化测试
node tests/e2e.test.mjs

# 3. 打包 Windows 独立成品（输出至 dist/AirLink-Windows/）
node scripts/build-windows.mjs

# 4. 编译 Android APK（需要 JDK 17 + Android SDK 34 + Gradle 8.7）
node scripts/build-android.mjs
```

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
