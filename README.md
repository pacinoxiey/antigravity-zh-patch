# antigravity-zh-patch

面向 **Google Antigravity 桌面端（Windows，已实测 v2.40.0 / v2.41.1）** 的**安全优先、升级韧性**简体中文本地化增量补丁工具。

> **合规声明**：本仓库仅包含纯开源增量补丁脚本、运行时 DOM 翻译引擎、自动化测试与中文词典 JSON，**不包含也不分发**任何 Google Antigravity 官方二进制文件或 `app.asar` 资源包。

---

## 1. 项目简介与核心特性

Google Antigravity 桌面端目前尚未提供官方内置中文界面。与直接分发整包 `app.asar` 或开启常驻本地调试端口（CDP）的传统方案不同，本项目采用**本地增量 Preload 钩子 + 词典/引擎解耦 + 运行时纯 DOM 叶子节点翻译**架构，核心特性如下：

- **零 EXE 二进制篡改**：绝不修改 `Antigravity.exe` 或翻转任何 Electron 安全 Fuse。
- **零常驻后台 / 零调试端口暴露**：不启动守护进程，不开启 `--remote-debugging-port`，不拦截网络请求或 IPC 业务通道。
- **词典与业务逻辑解耦**：内置 **532 条精确词条**与 **39 条动态模板规则**（覆盖通用、设置、模型与用量、运行环境、自动化任务、快捷键、反馈弹窗等），支持捕获组联动精确词典翻译。
- **DOM 物理免疫隔离区**：自动跳过代码编辑器、AI 回复 Markdown 正文、代码块、终端与用户输入内容，绝不误伤代码与对话数据。
- **不可变原版备份与一键无损回滚**：按 `<version>_<sha256前12位>` 隔离留存原版 `app.asar`，支持逐字节 SHA-256 校验还原。
- **内置按需未译文案热采集器**：平时 100% 关闭、零开销；按需开启后一键导出真实渲染且已过滤隔离区的未译英文文案。

---

## 2. 技术架构与实现原理

### 2.1 离线增量补丁管线

```mermaid
flowchart TD
    A["CLI (inspect / apply / restore / status)"] --> B["Phase 0 只读探测 (probe.mjs)"]
    B --> C{"安全门禁"}
    C -->|"Fuse 禁止 / 进程运行中 / 入口异常"| D["安全熔断退出"]
    C -->|"通过"| E["不可变备份 (backups/version-sha256/)"]
    E --> F["词典审计与分桶编译 (dict-compiler.mjs)"]
    F --> G["生成零依赖 IIFE (bundle-builder.mjs)"]
    G --> H["幂等注入 preload.js 并流式重打包 app.asar"]
    H --> I["写入 state/manifest.json"]
```

1. **Phase 0 只读安全探测（`src/core/probe.mjs`）**
   - 通过 `@electron/fuses` 只读读取 `Antigravity.exe` 的 Fuse 位，确认 `EnableEmbeddedAsarIntegrityValidation` 未强制开启；
   - 检查 `Antigravity.exe` 进程运行状态，防止文件占用导致半写损坏；
   - 定位 `resources/app.asar` 中的 `preload` 入口（如 `dist/preload.js`）并提取客户端版本号。
2. **版本与指纹隔离的不可变备份（`src/core/backup.mjs`）**
   - 首次打补丁前，按 `<version>_<sha256前12位>/app.asar` 留存纯净原版备份；
   - 维护本地 `state/manifest.json` 状态机，精准识别 `CLEAN`、`PATCHED`、`UPGRADED_OVERWRITTEN`（官方已升级覆盖）与 `MODIFIED_UNKNOWN` 四种状态。
3. **词典静态审计与分桶编译（`src/core/dict-compiler.mjs`）**
   - 构建期拦截跨文件重复 Key、受保护专有名词误翻、未锚定正则及嵌套量词（防 ReDoS）；
   - 按首词分桶（O(1) 索引）并支持 `translateGroups` 捕获组联动精确词典翻译。
4. **原生模块友好的流式 ASAR 重打包（`src/core/patcher.mjs`）**
   - 解析原始 ASAR Header 树，通过 `createPackageFromStreams` 原样保留所有目录结构、权限位与 `unpacked: true` 原生扩展标记，不触碰磁盘上的 `app.asar.unpacked` 目录；
   - 使用幂等围栏（`/* __AGY_ZH_BEGIN__ */ ... /* __AGY_ZH_END__ */`）追加注入代码，多次 `apply` 严格基于原版重建，绝不叠加多份代码。

### 2.2 运行时高性能安全 DOM 翻译引擎（`src/runtime/translator.mjs`）

- **注入形态**：以零外部 `require` 依赖、无 `eval` 的自包含 IIFE 形式追加在 `preload.js` 末尾，兼容 Electron `contextIsolation: true` 与 `sandbox: true`。
- **渲染性能与防自激**：`MutationObserver` 配合 `Set` 脏节点去重与 `requestAnimationFrame` 帧聚合批处理；使用 `WeakMap` 记录已译叶子节点与属性值，彻底避免 DOM 监听重入死循环。
- **匹配机制**：仅替换叶子 `TextNode`（保留首尾空白）及白名单属性（`aria-label`、`title`、`placeholder`、`data-placeholder`）；对 `<input>` / `<textarea>` / `[contenteditable]` 仅翻译占位提示属性，对其内部用户输入文本严格免疫。

---

## 3. 安全与能力边界说明

### 3.1 安全边界（绝不越界）
- **绝不修改可执行文件或绕过安全校验**：若未来官方版本启用 `EnableEmbeddedAsarIntegrityValidation: ENABLE`，工具会在探测阶段直接安全熔断并拒绝改包。
- **绝不暴露本地调试端口**：不使用 `--remote-debugging-port`（CDP），避免本机恶意脚本或跨站攻击接管会话。
- **绝不触碰业务数据流**：不拦截 `fetch` / IPC / WebSocket / OAuth 凭证，不发起任何联网请求。

### 3.2 DOM 物理免疫边界（防误伤）
- 自动剪枝跳过代码编辑器（`.monaco-editor`、`.view-lines`）、AI 回复与 Markdown 渲染区（`[data-markdown-root]`、`.markdown-body`、`.prose`、`<code>`、`<pre>`）、终端（`.xterm`）以及用户输入内容；
- 自动跳过超过 `maxTextLength`（默认 260 字符）的长段落、文件路径、URL、邮箱与纯数字编号；
- 刻意保留模型专有名词（如 `Gemini 4 Carbon` / `Neon` / `Hydrogen`）、插件/技能标识符、语音音色名与快捷键键帽原样不译。

### 3.3 已知覆盖边界与使用限制
- **系统原生菜单不覆盖**：Windows 系统托盘右键菜单及操作系统原生文件对话框由 Electron 主进程直接调用 OS API 生成，不属于 Web DOM，不在本渲染层补丁覆盖范围内。
- **退出方式要求**：执行 `apply` 或 `restore` 前必须**从系统托盘右键正常退出** Antigravity，避免通过任务管理器强杀进程导致后台 `language_server` 状态写入中断而触发重新登录。
- **云端实验特性（Mendel Flags）与版本更新**：Google 服务端动态下发的新实验界面若含有未收录的新英文词条，会自动优雅降级显示英文原文，不会白屏崩溃；客户端刚重启时受 `mendelFlagSync` 约 60 秒轮询周期影响，部分实验性侧边栏/编排器入口可能需等待联网同步后显示（与汉化无关）。官方自动更新覆盖 `app.asar` 后客户端会无损恢复英文原版，需重新执行一次 `apply`（建议在大版本更新前主动执行 `restore` 以保障官方增量更新顺畅）。

> **免责声明**：本项目为非官方开源学习与本地化辅助工具，与 Google 无关；修改本地安装包资源不受官方技术支持，使用者需自行评估风险。

---

## 4. 完整使用步骤与进阶维护

### 4.1 前置环境
- Windows 10 / 11
- Node.js `>= 20.0.0`

### 4.2 安装与初始化
```powershell
git clone https://github.com/pacinoxiey/antigravity-zh-patch.git
cd antigravity-zh-patch
npm install
```

### 4.3 标准使用流程
```powershell
# 1. Phase 0 只读探测（不修改任何文件；自定义安装目录可加 --app-dir "<路径>"）
npm run inspect

# 2. 干跑演练（不写盘）
node src/cli/index.mjs apply --dry-run

# 3. 从系统托盘右键正常退出 Antigravity 后，应用补丁
npm run apply

# 4. 查看当前状态（CLEAN / PATCHED / UPGRADED_OVERWRITTEN / MODIFIED_UNKNOWN）
npm run status
```

### 4.4 应急熔断与无损还原
- **临时退回纯英文启动（零改文件）**：
  ```powershell
  $env:AGY_ZH_DISABLE="1"; & "C:\Users\$env:USERNAME\AppData\Local\Programs\Antigravity\Antigravity.exe"
  ```
- **一键无损还原官方原版 `app.asar`**：
  ```powershell
  # 先从系统托盘正常退出 Antigravity
  npm run restore
  ```

### 4.5 版本升级与词典扩充（按需热采集）
- **官方更新覆盖后**：运行 `npm run status` 确认状态为 `UPGRADED_OVERWRITTEN`，随后执行 `npm run inspect` → 正常退出客户端 → `npm run apply` 即可在新版原包上重新增量注入。
- **补齐新版本未译文案**：
  1. 以采集模式启动客户端（平时不开启、零开销）：
     ```powershell
     $env:AGY_ZH_COLLECT="1"; & "C:\Users\$env:USERNAME\AppData\Local\Programs\Antigravity\Antigravity.exe"
     ```
  2. 浏览未汉化的设置页或弹窗。
  3. 在客户端内按 **`Ctrl + Alt + Shift + C`**，右下角会弹出提示并将去重后的未译 UI 文案以标准 JSON 模板复制到剪贴板。
  4. 将译文补充至 `dictionaries/*.json`（动态模板放入 `dictionaries/patterns.json`），运行审计与测试后重新 `apply`：
     ```powershell
     npm run audit:dict
     npm test
     npm run apply
     ```
