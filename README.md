# 离线语音转文字（Electron 桌面版）

用 Electron 把 [tinyasr](https://github.com/dkaraush/tinyasr) 的 WebAssembly 版包成一个 **Windows / Linux / macOS 都能跑的本地离线语音转文字桌面应用**。

- **应用名**：显示名一律是「离线语音转文字」——窗口标题、`productName`、macOS 菜单栏（app bundle 名）、dmg / zip 安装包文件名都跟着改；
  内部包名是 `offline-asr-desktop`，`appId` 仍是 `dev.tinyasr.desktop`（换掉会让老用户的权限 / 用户数据目录失效）。
- **语音转文字**：麦克风 → 16k 单声道 → tinyasr wasm → 实时字幕，全程离线，音频不上传。
- **转写结果可编辑**：停止录音后，只读字幕切成可编辑文本框，改完的字会被「复制」带走，也会同步进历史记录。
- **接着录不清空**：编辑框里已经有文字时点「开始录音」，原有文本会保留，新识别的内容**直接拼在它末尾**（不插换行、不覆盖）。
- **一键复制**：工具栏「复制」把当前文本写进系统剪贴板，并弹出「已复制 N 个字符」的提示。
- **历史记录**：每次会话结束自动留一条（时间 / 语言 / 文本），可查看、可再复制、可删除；写在用户数据目录，重开应用还在。
- 纯 CPU，不需要 GPU。
- **只支持两种语言**：中文（`zh-Hans` 简体 / `zh-Hant` 繁体，同一份模型）和英文（`en`）。tinyasr 一次识别只认一种语言，默认简体中文。
- **只做实时识别**：不做音频文件上传转写，也没有 txt / srt 导出（见 §7.2）。
- **不联网**：应用里没有任何网络请求，也没有任何 AI 改写 / 润色入口（0.4.0 起已整体移除）。

仍未做：托盘、模型管理界面、自动更新、全局快捷键（见 §7.11）。

---

## 1. 目录结构

```
tinyasr-desktop/
├─ src/
│  ├─ main/
│  │  ├─ main.js         主进程：窗口、macOS 菜单、权限、app:// 协议注册
│  │  ├─ protocol.js     app:// 自定义协议（带 COOP/COEP，见 §4.1）
│  │  ├─ models.js       模型目录定位与清单
│  │  ├─ history.js      历史记录读写（userData/history.json）
│  │  └─ ipc.js          IPC：模型清单 / 打开模型目录 / 麦克风 / 剪贴板 / 历史记录
│  ├─ preload/preload.js 只暴露这些方法给渲染进程
│  ├─ renderer/
│  │  ├─ index.html      界面：语言、开始/停止、复制、清空、字幕/编辑框、历史、状态栏（无顶栏 / 底栏）
│  │  ├─ styles.css
│  │  ├─ app.js          采集 / 三段式字幕 / 停止后可编辑 / 复制 / 历史记录
│  │  └─ recorder-worklet.js  AudioWorklet：重采样到 16k 单声道，40ms 一包
│  └─ worker/
│     └─ asr.worker.js   识别 Worker：wasm + 模型 + session + 事件转发
├─ resources/wasm/       tinyasr.wasm（单线程）、tinyasr-mt.wasm（多线程）
├─ models/               运行时模型目录（已被 .gitignore 忽略；npm run models 生成）
├─ tools/
│  ├─ fetch-models.mjs   从上游仓库下载模型（.gz）
│  ├─ verify-wasm.mjs    Node 里直接验证 wasm / 模型 / session / 实时出词
│  ├─ verify-worker.mjs  在 Node 里跑**真正的** asr.worker.js（补 browser shim）
│  └─ smoke-electron.js  Electron 冒烟测试：协议头、隔离、标题、语言、出词、编辑、复制、历史、轮换、缺模型提示
├─ build/entitlements.mac.plist   macOS 麦克风权限（不参与本应用的签名）
└─ package.json          electron-builder 配置（NSIS / dmg + zip / AppImage）
```

运行时数据（不进仓库）：

| 内容 | 位置 |
| --- | --- |
| 模型（`models/`） | 开发：项目根 `models/`；打包后：安装包内 `Resources/models`；都没有时：用户数据目录下 `models/` |
| 历史记录（`history.json`） | `~/Library/Application Support/离线语音转文字/history.json`（macOS）<br>`%APPDATA%\离线语音转文字\history.json`（Windows）<br>`~/.config/离线语音转文字/history.json`（Linux） |

模型目录优先级：`TINYASR_MODEL_DIR` > 项目根 `models/` > 安装包内 `Resources/models` > 用户数据目录。

---

## 2. 快速开始

```bash
cd tinyasr-desktop
npm install                      # 装 electron / electron-builder

npm run models                   # 下 zh.tzf + en-ru-uk.tzf + silero_vad.onnx + tinypar.tpar 到 ./models
npm start
```

> 本目录里 **`./models/` 已经放了一份可用模型**（zh + en-ru-uk + VAD + para，约 90MB，已在 `.gitignore` 里）。
> 开发模式（未打包）会自动优先用它，所以 `npm start` 直接就能跑；换机器时用 `npm run models` 重新下载。

界面里：选语言（默认简体中文）→「开始录音」→ 说话，字幕实时出现 →「停止录音」→ 文本变成可编辑，
点「复制」带走，右侧历史记录里也会多一条。

### 2.1 模型怎么来

```bash
npm run models            # 默认下载 zh.tzf / en-ru-uk.tzf / silero_vad.onnx / tinypar.tpar
node tools/fetch-models.mjs ja    # 想加别的语言包（然后在 app.js 的 MODELS 里登记语言代码）
```

| 文件 | 必需 | 说明 |
| --- | --- | --- |
| `zh.tzf` | 中文需要 | 47.5MB（gz 37.2MB），语言代码 `zh-Hans` / `zh-Hant`，同一份模型能出简体或繁体 |
| `en-ru-uk.tzf` | 英文需要 | 38MB，界面里只用它的 `en`（包里还有 ru / uk，但这里不暴露） |
| `silero_vad.onnx` | **是** | VAD，`tinyasr_load` 必须给；2.2MB |
| `tinypar.tpar` | 否 | 段落 / 换行模型（`tinyasr_set_para`）；有它 finish 时会发 `replace` 事件 |

注意：上游**没有单独的 `en.tzf`**，英语在 `en-ru-uk.tzf` 里。

### 2.2 为什么模型不进仓库

1. **体积**：四份文件约 89MB，其中两个 `.tzf` 各 38–48MB；Git 里存这种二进制，改一次版本就多一份完整副本，clone 会越来越慢。
2. **不是源码**：模型是上游发布的上游训练的产物，能随时用 `npm run models` 从上游 Release 拉回来；它的「版本」由上游决定，不需要跟着代码提交历史走。
3. **可复现性**：`.gitignore` 里同时列了 `models/`、`*.tzf`、`*.tpar`、`*.onnx`、`*.bin.gz`，所以无论用哪种下载方式（`npm run models`、手动丢文件、上游给的压缩包）都不会误提交。
4. **仓库里也不再放第二份**：仓库**只**认 `models/` 这一个运行时目录，测试和打包都读它，不存在「仓库内再复制一份」的情况。
   安装包里之所以带模型（`extraResources`），是为了让用户装完就能用（代价是 dmg 约 170MB）；那是构建产物，不进 Git。

---

## 3. 运行与验证

```bash
npm run verify:wasm   [音频]  # Node 里直接跑 wasm：加载、模型、session、实时出词、轮换
npm run verify:worker [音频]  # Node 里跑真正的 Worker（shim 掉浏览器全局）
npm run smoke         [音频]  # 真的开 Electron 窗口，检查协议头 / 标题 / 语言 / 实时出词 /
                              # 停止后可编辑 / 复制进剪贴板 / 历史记录落盘 / 改字同步 / 再复制 /
                              # 接着录不清空（新文本接在后面 + 并进原记录）/ 删除 / 轮换 / 缺模型提示 /
                              # 页面与菜单栏里没有任何 AI 修改 / 设置的入口
```

另外有一个「缺模型」模式：把模型目录指到空目录再跑 smoke，界面必须点名缺哪个包。

```bash
TINYASR_EXPECT_MISSING=1 TINYASR_MODEL_DIR=/tmp/empty-models npm run smoke
```

`verify:worker` 不是玩具：它 `eval` 的就是 `src/worker/asr.worker.js` 本体，只补了 `self` / `postMessage` / `onmessage` 和 `app://` 的 `fetch`。
`smoke` 会真的创建窗口，并把一段 16k 音频按 40ms 一包**直接灌给 Worker**（等价于 AudioWorklet 的输出，麦克风在无人值守环境里测不了），
然后走真实的「停止录音」流程，断言文本可编辑、剪贴板内容与编辑框一致、`history.json` 里真的有这条记录；
最后还会断言页面上查不到任何 AI 修改 / 设置的元件、菜单栏里没有「AI 修改」和 `⌘⇧P`、preload 也没有相关 API。
截图在 `/tmp/tinyasr-smoke-*.png`。历史记录写到临时 userData 目录，不会污染本机真实数据。

### 3.1 本机实测结果（macOS 27.3 / arm64）

环境：MacBook Air（Apple Silicon，arm64），Node 22.17，Electron 33.4.11，tinyasr wasm v10，
模型 `zh.tzf`(47.5MB) / `en-ru-uk.tzf`(38MB) / `silero_vad.onnx` / `tinypar.tpar`。
音频：macOS `say` 合成的 7.41s 中文（Tingting）和 4.99s 英文，`ffmpeg` 转 16k 单声道。

| 验证项 | 结果 | 证据 |
| --- | --- | --- |
| `verify:wasm` | ✅ | `validate=true`，唯一 import 是 `env.now`，`tinyasr_version()=10`；`zh.tzf` 172ms 加载 |
| 中文实时出词（wasm） | ✅ | 22 个事件 / 30 个 commit 词：`大家好，这里是离线语音转文字的测试，这段文字应该会被正确识别出来。` |
| `verify:worker` | ✅ | init / load / 换模型 / start / audio / stop / rotate 全过；英文出词 15 个：`Hello, this is a test of the offline speech recognition engine running on this computer.` |
| 多线程 | ✅ | 界面显示「tinyasr v10 · 4 线程」，`crossOriginIsolated=true` |
| `smoke` | ✅ 42 通过 / 0 失败 | 主链路（出词 / 编辑 / 复制 / 历史 / 轮换）+ 「顶栏 / 底栏 / AI 修改 / 设置入口都不存在」断言 |
| 缺模型模式 `smoke` | ✅ 13 通过 / 0 失败 | 点名 `zh.tzf` / `en-ru-uk.tzf` / `silero_vad.onnx`，给 `npm run models`，语言下拉为空，复制按钮变灰 |
| 页面没有顶栏 / 底栏 | ✅ | `.top` / `.brand` / `.tag` / `.bottom` / `#modeldir` / `#opendir` 都查不到；窗口标题仍是「离线语音转文字」；引擎信息移到状态栏右侧（`.statusbar #engine`）；缺模型黄条在页面顶部仍完整可见 |
| 窗口标题 | ✅ | `离线语音转文字`（`document.title` 与 `BrowserWindow.getTitle()` 一致） |
| macOS 应用名 | ✅ | `Info.plist` 的 `CFBundleName` / `CFBundleDisplayName` = `离线语音转文字`，`CFBundleIdentifier` = `dev.tinyasr.desktop`；`lsappinfo` 注册名也是「离线语音转文字」 |
| 打包（dmg + zip, arm64） | ✅ | `离线语音转文字-0.4.0-arm64.dmg` / `-mac.zip`，挂载后直接跑 |
| 打包后启动 | ✅ | 挂载 dmg 启动：标题正确、引擎 4 线程、模型取自 `Contents/Resources/models` |
| 停止后可编辑 | ✅ | 停止后 `#caption` 隐藏、`#editor` 显示且 `readOnly=false`，文本 = 30 词结果 |
| 一键复制 | ✅ | 点「复制」后 `pbpaste`（系统剪贴板）与编辑框内容一致，提示「已复制 34 个字符」 |
| 历史记录（打包后） | ✅ | 面板 1 条 + `~/Library/Application Support/离线语音转文字/history.json` 落盘，带时间 / 语言 / 文本 |
| 改字同步 | ✅ | 编辑框改成带「【人工修正】」的文本后，`historyList()`、面板、磁盘三处都变 |
| 接着录不清空 | ✅ | 编辑框 94 字符 → 再录 3 秒 → 153 字符，新文本直接拼在末尾（无换行）；录音中 `#base` 仍显示原文；历史记录仍是同一条（没有重复） |
| 重启后仍在 | ✅ | 退出应用重新打开：面板与 `history.json` 里仍是改完的那条（`2026-12-31 09:28 · 简体中文`） |
| 历史记录再复制 / 删除 | ✅ | 面板「复制」写进剪贴板；「删除」后面板清空、`history.json` 变 `[]`、回到空态 |
| AI 修改已整体移除 | ✅ | 打包后实机：页面查不到按钮 / 下拉 / 弹窗 / 设置页 / 「撤销润色」，`document.querySelectorAll('.modal').length === 0`，工具栏只剩 开始录音 / 复制 / 清空；菜单栏 = 离线语音转文字 / 编辑 / 窗口，编辑菜单 = 撤销 · 重做 · 剪切 · 复制 · 粘贴 · 全选（没有 `⌘⇧P`）；preload 只有识别 / 历史 API；历史记录条目只剩 `id / at / lang / langLabel / text`（无 `original` / `polish`） |
| 移除后主链路 | ✅ | 打包后灌 7.41s 中文音频 → 30 词、停止后可编辑、点「复制」提示「已复制到剪贴板。」、历史记录写入 1 条且文本与编辑框一致 |
| **麦克风采集** | ❌ 未验证 | 见 §7.4：本机 Chromium 枚举不到任何 `audioinput`，`getUserMedia` 报 `Requested device not found` |
| 中文用中文语音验证 | ✅ | 7.41s 中文合成音，识别文本与原文逐字一致 |
| Windows / Linux | ❌ 未验证 | 只做了代码与打包配置层面的准备 |
| 签名 / 公证 | ❌ 未做 | 按需求不做，`electron-builder` 报 `skipped macOS application code signing` |

---

## 4. 技术要点

### 4.1 为什么必须用 `app://` 而不是 `file://`

`SharedArrayBuffer` 只在 **跨源隔离（cross-origin isolated）** 的页面里可用，而这要求页面响应同时带：

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

`file://` 拿不到响应头，用 `file://` 打开页面就只能跑单线程。所以主进程里：

1. `protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard, secure, supportFetchAPI, corsEnabled, stream } }])`（必须在 `app.whenReady()` 之前）；
2. `protocol.handle('app', ...)` 里读文件并返回 `Response`，**每个响应都带上这两个头**（见 `src/main/protocol.js`）。

一个 origin 挂四块内容，避免 COEP 下的跨源子资源麻烦：

| 路径 | 来源 |
| --- | --- |
| `app://tinyasr/renderer/*` | `src/renderer` |
| `app://tinyasr/worker/*` | `src/worker` |
| `app://tinyasr/wasm/*` | `resources/wasm`（打包后在 `Resources/wasm`） |
| `app://tinyasr/models/*` | 运行时模型目录 |

页面里可以直接确认：DevTools 输入 `crossOriginIsolated` 应为 `true`。

### 4.2 音频链路

```
麦克风(getUserMedia, 三件套全关)
  → MediaStreamSource
  → AudioWorklet「capture」：线性插值重采样到 16kHz 单声道 f32，攒 640 样本(40ms) 一包
  → 主线程 postMessage(转移 ArrayBuffer)
  → Worker → wasm 堆 → tinyasr_session_push
```

- `echoCancellation / noiseSuppression / autoGainControl` **必须显式关掉**：模型是按未处理的原始音频训练的。开了这三个，识别率会明显掉。
- 重采样放在 AudioWorklet 里做（线性插值 + 残余样本跨块保留，保证不随时间漂移），主线程不碰 DSP。
- tinyasr 只吃 `单声道 float32 / 16kHz / [-1,1]`，内部 chunk 是 640ms（`tinyasr_chunk_ms()`），但**推送可以 40ms 一包**，库自己攒。

### 4.3 三段式字幕（`commit` / `partial.open` / `partial.tail`）

tinyasr 的事件（`include/tinyasr.h` v10）：

```jsonc
{"type":"commit","words":[{"text":"Hello,","start":0.52,"end":0.9}]}  // 最终词，追加
{"type":"replace","words":[...]}                                      // 有 tinypar 时 finish 用全上下文替换本会话
{"type":"partial","open":[...],"tail":[...]}                          // 未定稿，替换上一条 partial
{"type":"eou","at":3.1,"p":0.93}                                      // 断句点
```

渲染规则（`src/renderer/app.js`）：

- `commit` 的词进 `#frozen`，**只追加**（增量渲染，不重排）；
- `partial` 每次都**整体替换** `#open` + `#tail`，绝不把抖动的内容铺到已定稿区：
  - `#open`：比 tail 稳的词，正常颜色；
  - `#tail`：还在漂的最后几个词，灰色斜体，视觉上明显"未定"；
- `replace` 只替换"本会话"的已定稿词（跨会话轮换时不会吞掉前面的文本，见 §4.5）；
- `eou` 不画。

### 4.4 Worker 与 wasm 的接口

`resources/wasm/tinyasr.wasm` 是**裸 wasm**（没有 emscripten 胶水），导出就是 C API 本身：

```
tinyasr_version / tinyasr_load / tinyasr_free / tinyasr_alloc / tinyasr_dealloc
tinyasr_chunk_ms / tinyasr_lang_count / tinyasr_lang
tinyasr_session_new / _push / _finish / _free / _lang / _set_context
tinyasr_set_para / tinyasr_set_threads / tinyasr_set_parallel_for
tinylid_*   ← 语种识别也编在同一份 wasm 里（未接线，见 §7.3）
```

用法（`asr.worker.js`）：

- 唯一 import 是 `env.now`（秒，必须提供）；
- 字符串 / 模型 / PCM 都靠自己 `tinyasr_alloc` 拷进 wasm 堆，返回的 `char*` 用 `mem()[p]` 读到 `\0`；
- 返回的 JSON 指针在下一次调用前有效，所以**每次立即 `JSON.parse`**；
- `beam` 传 **1（贪心）**：见 §7.1。

Worker 的消息协议：

| 进 | 出 |
| --- | --- |
| `{type:'init', wasmUrl, mtUrl, vadUrl, paraUrl, threads}` | `{type:'ready', threads, mt, version}` |
| `{type:'load', file, url}` | `{type:'loaded', file, langs, ms}` |
| `{type:'start', lang}` | `{type:'started', lang, chunkMs}` |
| `{type:'audio', x: Float32Array(640)}` | `{type:'events', ev:[...]}` |
| `{type:'rotate'}` | `{type:'rotated', offset}` |
| `{type:'stop'}` | `{type:'stopped'}` |
| — | `{type:'error', text}` |

### 4.5 会话轮换（内存只涨不落）

实时会话在慢设备上内存会持续增长，这里做了兜底：`MAX_SESSION_MS = 8 分钟`，到点 `finish` 旧 session、立刻开一个新的，
并在 Worker 里维护 `offset`，把新 session 从 0 开始的时间戳**平移回全局时间**，所以字幕文本与时间轴连续；
`replace`（tinypar）只作用于当前会话，渲染端用 `sessionCommitted` 记账，轮换时清零。

### 4.6 模型按需加载 / 缺什么提示什么

界面不写死模型路径，启动时：

1. `models:info` 列一遍模型目录（`.tzf` / `.onnx` / `.tpar` / `.bin`）；
2. `MODELS` 里登记的语言包里，缺哪个就列进顶部黄条，**逐个点名文件名 + 语言 + 是否必需**；
3. 同时给出模型目录的绝对路径和 `npm run models` 这个补法；
4. `silero_vad.onnx` 缺失属于硬阻塞（任何识别都跑不了），此时引擎不启动、语言下拉为空、按钮全灰；
   只是缺某一个语言包时，另一个语言仍然可用，黄条只提示缺的那个。

加载是**按需**的：选中语言后 `load` 一次性把对应 `.tzf` 读进 wasm 堆（切换语言时先 `tinyasr_free` 释放旧模型）。

### 4.7 多线程（默认自动尝试）

wasm 里线程不是 `tinyasr_set_threads`（那是 std 线程），而是 `tinyasr_set_parallel_for`：宿主提供 `parallel_for`，库把大步骤拆成 task 交给你。
`asr.worker.js` 里实现了上游 demo 用的那套（`SharedArrayBuffer` + `Atomics` + blob helper worker）：

1. 用 `WebAssembly.Memory({ shared: true })` 实例化 `tinyasr-mt.wasm`；
2. 起 `N-1` 个 helper worker（同一份 module、同一块共享内存），各自 `__stack_pointer` / `__wasm_init_tls`；
3. 主线程侧 `parallelFor(n, task, ctx)` 通过 `ctl` 这个 `Int32Array` 分配 task，跑完 n 个才返回；
4. 加载模型后 `tinyasr_set_parallel_for(m, m.tinyasr_web_parallel_for(), 0, H+1)`。

**开启条件**（全部满足才会走多线程）：页面跨源隔离（§4.1 已保证）、`resources/wasm/tinyasr-mt.wasm` 存在、`navigator.hardwareConcurrency > 1` 且 `MAX_THREADS`（默认 4）。

失败（10 秒超时 / helper 起不来 / 不是 mt 构建）会 **自动回退单线程**，控制台有 `多线程初始化失败，退回单线程`，界面上会写「单线程」。

踩过的两个坑，改这里时别退回去：

1. 多线程版的内存是 `SharedArrayBuffer`，`TextDecoder.decode()` **不接受 shared 视图**，读字符串必须 `mem().slice(p, e)` 而不是 `subarray`；
2. **每个 helper worker 要单独 `tinyasr_alloc` 自己的栈顶（1MB）和 TLS 块**，否则所有线程共用一个栈，第一次并行步骤就把渲染进程踩崩（SIGSEGV）。

### 4.8 停止后可编辑 / 一键复制 / 历史记录

**两种文本形态**（`app.js` 里的 `mode`）：

| 状态 | 显示 | 说明 |
| --- | --- | --- |
| `live` | `#caption`（三段式 span，只读） | 录音中实时渲染，跟着最新文字滚动 |
| `edit` | `#editor`（`<textarea>`） | 停止录音后把字幕的整体文本灌进去，自动聚焦，直接改 |

- 停止录音时先等 Worker 的 `stopped` 消息（`finish` 产生的事件排在它前面），保证 `replace` 出来的最终文本不会丢，再切到 `edit`；
- 一句都没识别出来时不进编辑态，也不留空的历史记录（如果这次是接着原有文本录的，原有文本原样保留、历史记录不动）；
- 「清空」把文本区和编辑态一起重置到空态，但**不动历史记录**（历史记录有自己独立的删除入口）。

**接着录：不清空已有文本**（`beginTranscript()`）：

- 点「开始录音」时，如果当前处于 `edit` 态且编辑框里有文字，先把这段文字记成 `baseText`（去尾部空白），只把本次会话的 `transcript` 归零；
- 录音过程中，这段原有文本显示在字幕区最上面（`#base`，灰色），新识别的词直接接在它末尾，所以边录边能看到「上文 + 新内容」；
- 停止后合并成 `原有文本 + 新文本`：**直接拼接，不插换行也不插空格**（按需求），原有内容与内部格式原样保留；
- 这条合并后的文本会**并进原来那条历史记录**（`history:update`），不会在历史里多出一条内容重复的记录；只有从空文本开始录才会 `history:add` 新建一条；
- 如果这次一句都没识别出来，编辑框内容与历史记录都保持原样。

**一键复制**走主进程的 `clipboard.writeText`（IPC `clipboard:write`）：渲染进程在 `sandbox: true` + `app://` 下用 `navigator.clipboard` 不保证可用，
Electron 的 `clipboard` 模块在任何环境都写得到系统剪贴板。复制成功后弹「已复制 N 个字符」的提示，状态栏同时写「已复制到剪贴板。」。

**历史记录**（`src/main/history.js`）：

- 存储：`app.getPath('userData')/history.json`，一个数组，最新的在前，只留最近 200 条；单条文本上限 5 万字符；
- 写入：所有读改写排在一条 Promise 链上（不会并发丢更新），先写 `history.json.tmp` 再 `rename`，不会留下写一半的坏文件；
- 字段：`{ id, at(ISO), lang, langLabel, text }`，界面上显示本地时间到分钟 + 语言 + 文本（最多 3 行，超出省略）；
- 会话结束时 `history:add`；用户在编辑框里改字时 400ms 防抖 `history:update`，所以复制和历史记录取到的都是**改完的版本**；
- 删除：`history:remove`，如果删的正是当前这段文本对应的记录，就把 `session.historyId` 清掉，避免继续往一条不存在的记录里写；
- 文件读坏 / 版本不对时当作空历史，不会让应用起不来。

IPC 一览：

| 通道 | 作用 |
| --- | --- |
| `models:info` / `models:open-dir` | 模型清单 / 打开模型目录 |
| `app:ensure-mic` | macOS 麦克风权限 |
| `clipboard:write` | 复制文本到系统剪贴板，返回写入长度 |
| `history:list` / `history:add` / `history:update` / `history:remove` / `history:file` | 历史记录读写与路径 |

---

## 6. 打包

```bash
npm run dist:mac     # macOS：dmg + zip（arm64，产物名跟着 productName）
npm run dist:win     # Windows NSIS 安装包
npm run dist:linux   # Linux AppImage + deb + rpm
```

CI（`.github/workflows/build.yml`）：push 到 `main`、打 `v*` 标签或手动触发，三平台各跑一个 job
（`windows-x64` / `macos-arm64` / `linux-x64`），产物用 `upload-artifact` 上传；
构建前先 `npm run models` 把模型下到 `models/`，再强校验四个必需文件（脚本下载失败退出码仍是 0，所以必须二次校验）。
**Linux job 固定 `ubuntu-24.04`**：electron-builder 25 内置的 fpm 1.9.3 依赖 rpm 的 `buildroot` 宏，
而 rpm ≥ 4.19（如 `ubuntu-latest` 已到 26.04 + rpm 6.0.1）忽略该宏，rpm 目标会在 rpmbuild 阶段
以 `error: File not found: …/BUILD/<name>-<ver>-build/BUILDROOT/…` 报错；workflow 里也加了 rpm 版本断言提前拦住。

发版：push `main` 与手动触发只上传 artifact；**打 `v*` 标签**才会多跑一个 `release` job，
把三平台的安装包（exe / dmg / zip / deb / rpm / AppImage + blockmap）挂到同一条 Release 上。
Release 默认是**草稿**（安装包都没签名，先人工验再 Publish），`gh release upload --clobber` 保证同一 tag 重跑能覆盖资产。

配置在 `package.json` 的 `build` 里，要点：

- `appId` 固定 `dev.tinyasr.desktop`；`productName` 是「离线语音转文字」，所以产物是 `离线语音转文字-0.4.0-arm64.dmg` / `-mac.zip`，
  装出来的 app 是 `离线语音转文字.app`，macOS 菜单栏左上角显示的就是这个名字；
- `extraResources` 把 `resources/wasm` 拷到 `Resources/wasm`、把 `models` 拷到 `Resources/models`（主进程按 `process.resourcesPath` 找）；
- 所以 dmg 约 170MB：模型跟着安装包走，装完即用；仓库里那份 `models/` 仍然不进 Git（§2.2）；
- 三个 target 都是 `--publish never`，不会上传。

**签名 / 公证：本应用不做**（也没有证书），构建日志里会出现 `skipped macOS application code signing`。
第一次从 dmg 里拖出来运行时，Gatekeeper 可能提示「无法验证开发者」，需要在「系统设置 → 隐私与安全性」里放行；
真发布时按 electron-builder 文档配 `CSC_LINK` + `notarytool` 即可：

- Windows：`win.certificateFile` + `certificatePassword`（或 `CSC_LINK` / `CSC_KEY_PASSWORD`），否则 SmartScreen 会拦。
- macOS：`hardenedRuntime: true` 已开，`entitlements` / `entitlementsInherit` 指向 `build/entitlements.mac.plist`（含 `com.apple.security.device.audio-input`），还需要：
  1. Developer ID 证书（`CSC_LINK`）；
  2. `mac.notarize: true` 或 afterSign 脚本走 `notarytool`；
  3. `extendInfo.NSMicrophoneUsageDescription`（已写）——**没有这条键，第一次调 `getUserMedia` 会直接崩**；
  4. 首次运行系统会弹「离线语音转文字想访问麦克风」，用户必须点允许。
- Linux：AppImage 不需要签名；麦克风走 PipeWire/PulseAudio，无额外声明。

---

## 7. 已知缺陷 / 刻意没做的事

1. **beam search**：库的默认 `beam=4` 在长时间快语速音频上可能整段不出词，且慢约 20%。这里统一用 `beam=1`（贪心），流式文本本来就是贪心。想要更高精度可以改 `asr.worker.js` 的 `BEAM`，但要自己承担这个风险。
2. **不做文件转写 / 导出**：按需求收窄，只保留实时识别。`tinyasr_file_*`（整段音频、滑动窗口）和 txt / srt 导出的入口、IPC、UI 都没有。
3. **语种识别没接线**：`tinylid`（`tinylid_detect`，78 种语言，编在同一份 wasm 里）可以自动猜语种，但"猜错要重放已有音频"的复杂度不属于当前范围，现在只让用户手选。
4. **麦克风采集在本机没验证成功**：macOS 27.3 上，Electron 33（Chromium 130）里 `navigator.mediaDevices.enumerateDevices()` **一个 `audioinput` 都列不出来**
   （只有 `videoinput` 和 `audiooutput`），`getUserMedia({audio:true})` 直接报 `Requested device not found`；
   而系统层面麦克风是存在的（`system_profiler` / `ffmpeg -f avfoundation -list_devices` 都能看到「MacBook Air麦克风」），
   应用的麦克风权限也是 `granted`。所以「点开始录音 → 说话 → 出词」这条**真机麦克风路径没有被验证**，
   打包验证里是用「把 16k 音频按 40ms 一包注入 Worker」的方式覆盖了它的下游（识别 → 编辑 → 复制 → 历史）全部逻辑。
   怀疑是本机在远程 / 虚拟音频会话下 CoreAudio 输入设备对 Chromium 不可见，或 Electron 33 对 macOS 27 的兼容问题；换一台机器或升级 Electron 后应重新验证。
5. **多线程只在这台 arm64 机器上测过**（4 线程 / Electron 33）：Windows、Linux 和 Intel Mac 上没测；异常会自动回退单线程，最坏情况是变慢。
6. **没有流控**：录音时 Worker 收到就处理，不做丢帧/背压。极慢的机器上如果处理跟不上实时，音频会在 Worker 的消息队列里堆积（内存上涨）。靠会话轮换兜底。
7. **界面仍然很简单**：没有波形、没有 VAD 指示、没有点击词回放、没有滚动锁定开关、没有搜索历史记录、没有导出。
   历史记录只留最近 200 条，且没有单独的「清空全部历史」入口（只能一条条删）。
8. **Windows / Linux 没跑过**：只做了代码与打包配置层面的准备（macOS 已打成 dmg + zip 并实机验证过）。
9. **单模型常驻约 110MB**：`tinyasr_load` 需要 VAD 字节，这里把整包读进 wasm 堆（加载峰值约 148MB），加载完立刻释放原始副本；切换语言会先释放旧模型。
10. **历史记录是明文 json**：不做加密，也不做多窗口并发写（单窗口使用）。想清空直接删 `history.json` 即可。
---

## 8. 验证记录

完整结果见 **§3.1** 的表格；复现命令（macOS / arm64）：

```bash
say -v Tingting -o /tmp/zh.aiff "大家好，这里是离线语音转文字的测试，这段文字应该会被正确识别出来。"
ffmpeg -v error -y -i /tmp/zh.aiff -ac 1 -ar 16000 /tmp/zh_speech.wav

VERIFY_LANG=zh npm run verify:wasm   -- /tmp/zh_speech.wav
npm run verify:worker                -- /tmp/en_speech.wav
npm run smoke                        -- /tmp/en_speech.wav
TINYASR_EXPECT_MISSING=1 TINYASR_MODEL_DIR=/tmp/empty-models npm run smoke

npm run dist:mac
hdiutil attach "dist/离线语音转文字-0.4.0-arm64.dmg" -nobrowse
open -n "/Volumes/离线语音转文字 0.4.0-arm64/离线语音转文字.app" --args --remote-debugging-port=9333
```

> 打包后的验证用的是「启动应用 + CDP（`--remote-debugging-port`）驱动页面」的方式：
> 页面里的 `loadModel` / `startSession` / `worker` / `stopRecording` 都在同一个全局词法作用域，可以直接调，
> 所以能在**真实安装包**里跑「注入音频 → 停止 → 编辑 → 复制 → 历史记录 → 重启后仍在」整条链路。

