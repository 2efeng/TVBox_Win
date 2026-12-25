# TVBox Win

TVBox Win 是一款适用于 **Windows x64** 的桌面影视播放器。支持 TVBox 订阅、跨站搜索、直播、网盘分享链接和视频直链播放，内置 libmpv 和 Chromium 两种播放内核。

![TVBox Win 首页](docs/screenshots/styles/cinema.png)

## 快速上手

在首页选择内置站点，按分类浏览或跨站搜索。找到影片后，选择来源和剧集即可播放。

- **添加订阅**　点击首页「＋」，粘贴 TVBox 订阅地址，点「添加并启用」。多仓地址可用「解析多仓」勾选所需源，本地文件可用「导入本地 JSON」批量添加。
- **播放分享链接**　打开首页「分享链接直接播放」，粘贴网盘分享文本（可含提取码）或 MP4、MKV、M3U8 等直链。支持夸克、UC、百度、阿里云盘、115 等网盘。
- **配置网盘**　需要登录时，前往「设置中心 → 网盘账号」。如需搜索网盘资源，在首页「＋ → 配置网盘资源」填写自己的搜索接口。
- **观看直播**　支持 M3U、TXT 和 JSON 频道列表。同名频道自动合并并保留多条线路。选择直播站点后，点击「直播体检」检查线路是否可用。

部分依赖安卓 JAR 的站点无法在 Windows 上直接运行。遇到带锁站点，可点击查看原因，或使用「找同名站」查找可用的替代站点。

## 播放与续看

播放器支持切换线路、清晰度和音轨，加载内嵌或外挂字幕，也可按作品设置跳过片头片尾。点播进度按集保存，可从首页或历史记录继续观看。

| 操作 | 快捷键 | 操作 | 快捷键 |
| --- | --- | --- | --- |
| 播放或暂停 | `空格` | 快退或快进 | `←` / `→` |
| 上一集或下一集 | `P` / `N` | 选集 | `E` |
| 切换音轨 | `A` | 字幕菜单 | `C` |
| 全屏 | `F` | 画中画 | `I` |
| 画面比例与翻转 | `V` | 播放信息与缓冲状态 | `Q` |

## 数据备份

换电脑或重装前，在「设置中心 → 数据备份」选择「导出迁移备份」。恢复时在同一页面选择「导入迁移备份」。

迁移备份包含订阅、收藏、分集进度、搜索历史和偏好设置，可勾选同时导出后端配置和账号凭据。字幕文件和缓存不随备份迁移。

**备份文件为明文，可能包含网盘登录凭据和 WebDAV 密码。** 请妥善保管，反馈问题时不要上传备份文件。

## 项目结构

```text
TVBox_Win/
├── main/                 Electron 主进程，管理窗口、托盘和本地数据
│   ├── main.js           应用入口，负责启动和退出
│   ├── preload.js        向页面提供主进程接口
│   ├── gateway/          处理媒体请求、分段缓存和预读
│   └── mpv.js            启动和控制原生播放器
├── renderer/             首页、播放器和设置页面
│   ├── js/               页面逻辑，入口为 app.js、player.js、settings.js
│   └── css/              页面样式和主题
├── backend/              内置引擎，子进程入口为 pipe.cjs
├── lib/                  订阅解析、外部站点调度、音轨探测和字幕提取
├── drpy-corpus/          内置的社区站点脚本
├── native/               C# 播放器源码，负责 libmpv 调用和画面渲染
├── tools/mpv/            编译生成的播放器、libmpv 动态库和许可文件
├── scripts/              编译、打包和测试脚本
├── build/                NSIS 安装脚本
├── data/                 115 预置分享索引
├── dist/                 构建产物，打包时生成
├── tests/                自动化测试和媒体样例生成脚本
├── docs/                 界面截图和技术文档
└── package.json          依赖、npm 命令和打包配置
```

页面通过 `tvbox://app` 向主进程发起请求。主进程通过 Windows 命名管道与内置引擎通信，外部订阅由 [lib/ext-source-engine.js](lib/ext-source-engine.js) 调度。播放时，媒体网关为 Chromium 或 libmpv 提供视频数据。

## 本地开发

### 从源码启动

使用 Windows x64 和 Node.js 22.12.0 及以上版本，推荐与 [CI](.github/workflows/windows.yml) 一致的 Node.js 24。原生播放器编译需要 .NET Framework 4.x 的 `csc.exe`，首次构建还会用到 `curl.exe` 和 `tar.exe`。

```powershell
git clone https://github.com/2efeng/TVBox_Win.git
cd TVBox_Win
npm.cmd ci
npm.cmd start
```

已有源码时，从项目根目录执行最后两条命令即可。`npm.cmd start` 会校验并按需获取 libmpv，编译 `tools/mpv/TVBoxPlayer.exe`，然后启动 Electron。日常开发也可双击 `启动.bat` 启动，用 `停止.bat` 退出。

### 调试与排查

**页面调试**　在首页、播放器或设置窗口按 `Ctrl+Shift+I` 打开开发者工具。在 Console 查看错误，在 Sources 中为 `renderer/js/` 下的脚本设置断点。

**主进程调试**　完成首次编译后，退出开发实例，在项目根目录运行以下命令。Electron 会暂停并等待调试器连接。

```powershell
.\node_modules\.bin\electron.cmd --inspect-brk=127.0.0.1:9229 .
```

用 VS Code 的 Node.js 调试器附加到 `127.0.0.1:9229`，在 [main/main.js](main/main.js) 设置断点后按 `F5` 继续。

**播放排查**　播放时按 `Q` 查看内核、缓冲和丢帧。在「设置中心 → 应用设置 → 运行日志」将日志等级设为「调试详情」，复现问题后从托盘选择「打开日志目录」。开发版的 `logs/` 下，`main.log` 记录主进程事件，`backend.log` 记录引擎输出，`play-debug.log` 记录播放过程。

### 测试与打包

在项目根目录执行以下命令。打包前先退出开发实例，避免原生播放器文件被占用。

| 命令 | 用途 |
| --- | --- |
| `npm.cmd run build:native` | 单独编译 C# 播放器，修改 `native/` 后可用它检查编译结果 |
| `npm.cmd run test:smoke` | 快速检查页面交互和 Worker 加载 |
| `npm.cmd run test:media` | 用合成的 MKV、MP4 和 HLS 测试音轨、字幕、解码和续播 |
| `npm.cmd test` | 运行 Node.js 测试和两组 Electron 测试 |
| `npm.cmd run dist` | 检查引擎、编译原生播放器，在 `dist/` 生成 `TVBoxWin-Setup.exe` 和 `TVBoxWin-Portable.exe` |

## 免责声明

- 第三方站点、直播和网盘内容的版权归相应权利人所有。请在授权范围内播放、下载或分享内容，并遵守适用法律及平台服务条款。
- 项目无法保证第三方内容的合法性、准确性或持续可用性。网盘原画播放、试看时长和下载权限取决于账号及服务商规则。
- 订阅可能包含第三方脚本。请仅导入可信来源的配置，避免向不明接口提交密码、Cookie 或访问令牌。

## 许可

项目代码采用 MIT 许可。第三方组件和脚本遵循各自的许可，详见 [libmpv](tools/mpv/NOTICE.txt)、[Python 运行时](lib/python/NOTICE.md) 和 [drpy 源库](drpy-corpus/README.md)。
