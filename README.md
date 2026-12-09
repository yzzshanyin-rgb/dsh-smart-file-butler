# dsh-smart-file-butler

面向 DeepSeek Harness 的智能本地文件管家。当前候选版为 **1.0.0-rc.2**，支持目录授权、扫描、分类、查重、搜索和整理预览。在支持写入沙箱的本地卷上，可经人工确认批量移动、重命名及撤销。

## 安装

npm 候选版安装包面向 **Apple Silicon（macOS 14 或更新版本）**，要求 DSH **0.2.2-rc.5**。

```sh
dsh plugin --profile web add dsh-smart-file-butler@1.0.0-rc.2
dsh web
```

### 本地源码构建

本地源码构建需 Node.js 22.13 或更高版本、npm 及 C 编译器。macOS 可安装 Xcode Command Line Tools。Linux 源码编译需要提供 `statx` 挂载标识的内核及系统头文件，以及可用的 `/proc/self/fd`。

```sh
npm ci
npm run build
dsh web --patch ./cordis.dev.yml
```

在 macOS Apple Silicon 上，也可将本机编译的 Bundle 安装到已有 DSH 配置中。

```sh
npm pack
dsh plugin --profile web add ./dsh-smart-file-butler-1.0.0-rc.2.tgz
dsh web
```

使用 DSH 启动时给出的本机登录链接。进入 DSH 后选择 **智能文件管家**，或在同一地址和端口打开 **`/smart-file-butler`**，例如 `http://127.0.0.1:3080/smart-file-butler`。Bundle 要求 DSH **0.2.2-rc.5**。npm 发布包只包含 macOS Apple Silicon 原生适配器。Linux 用户从源码加载只读版时，用 `npm ci --force` 安装锁定的开发依赖，再执行 `npm run build` 和上面的 Cordis overlay 命令。

## 整理与撤销

1. 在 **目录与规则** 添加需要整理的文件夹。目录默认只读。开启 **允许人工审批后整理** 可为该目录授权写入。
2. 在 **扫描与分类** 开始扫描，查看分类依据、错误与索引结果。扫描中可取消。
3. 在 **整理预览** 选择分类方式或命名模板。查看原路径、目标路径和冲突。可以全选、取消选择、编辑目标并保存调整。
4. 选择 **确认执行**，核对确认框中的目录和数量。文件管家会重新核验源文件与实际目标并报告每个操作的结果。
5. 在 **操作历史** 查看失败明细、导出 JSON 报告，或为已成功项生成撤销预览。恢复也需要确认。占用的原位置不会被覆盖。

**异常恢复** 页可核对中断批次的源与目标、为确认未执行的项目生成新预览，以及创建和校验 SQLite 备份。数据库损坏时，页面进入只读诊断模式。选定备份恢复并重启 DSH 后，请在 **目录与规则** 重新确认只读访问，再核对历史和磁盘状态。恢复保留原数据库和日志，实际文件保持原位。

**重复文件** 使用文件大小分组和流式 SHA-256 校验。报告列出建议保留项，并按物理文件身份扣除硬链接的重复占用。索引可按文件名、分类、扩展名、目录、大小和修改时间筛选。

### 从 DSH 对话发起分析

授权时可单独开启 **允许 DSH 模型查看文件元数据**。例如在 DSH 中说「找出已授权下载目录中的重复文件，并给出按类型整理的预览」或「生成上一次整理的撤销预览」。在浏览器中审查并确认后执行。

开启模型元数据访问时，文件名、相对路径、大小、时间及查重摘要等工具结果会进入所用的模型服务。文件正文、绝对路径和从正文生成的标题命名建议保留在本地。模型接口列表及输入见 [工具与配置](docs/implementation.md)。

### 终端入口

```sh
node dist/cli.js authorize "$HOME/Downloads" --max-depth 6 --exclude '缓存/**'
node dist/cli.js roots
node dist/cli.js scan <目录ID>
node dist/cli.js duplicates <扫描ID>
node dist/cli.js plan <扫描ID> --mode rename --ext jpg --template '{date}_{seq}'
node dist/cli.js revoke <目录ID>
```

安装包提供 `smart-file-butler` 命令，可用 `--help` 查看参数。CLI 和 DSH 需使用同一状态目录。实际执行入口位于经过授权的 DSH Web 界面。

### 命名与规则

支持 `{name}`、`{ext}`、`{date}`、`{year}`、`{month}`、`{category}`、`{seq}` 和 `{title}`。日期可取修改时间（UTC）、照片拍摄日期或文档标题中可确定的日期。目标目录也支持使用 `{category}`、`{year}`、`{month}` 和 `{date}`。对缺少拍摄元数据的文件，拍摄日期模式会跳过。支持读取 JPG、PNG、WebP 和 TIFF 的可用 EXIF。TXT、Markdown、DOCX 以及带可识别标题字段的 PDF 支持本地提取标题。

自定义规则可按扩展名、文件名、关键词、目录、大小、修改时间、MIME 和类别匹配，动作包括移动、改名、指定类别和保留原位。优先级相同而动作不同的规则会产生冲突提示。示例可通过 `node dist/cli.js rules ./rules.json` 导入。

```json
[
  {
    "id": "pdf",
    "name": "PDF 归档",
    "enabled": true,
    "priority": 20,
    "when": { "extensions": [".pdf"] },
    "action": { "directory": "文档/PDF" }
  }
]
```

AI 分类与命名建议默认关闭。配置服务后，在目录设置选择 L0 完全离线、L1 基础元数据、L2 文件名及相对路径或 L3 标题及内容片段。AI 建议会逐文件显示接收服务和拟发送的数据，选择确认后才发送。L3 的内容片段最多 800 个字符。建议须经预览校验，服务不可用时仍可使用离线预览。已发送的数据无法由插件撤回。

## 兼容性与验证

| 环境 | 支持范围 |
| --- | --- |
| macOS Apple Silicon / DSH 0.2.2-rc.5 | 支持扫描及预览。写入和撤销取决于目录能力检查，受限宿主可能禁止启用系统写入沙箱。macOS 27.0.1 验证了两种状态。 |
| Linux | 可从源码构建与加载只读版，依赖 `statx` 和 `/proc/self/fd`。当前 npm 分发包仅兼容 macOS arm64。 |
| Windows | 当前缺少文件系统适配，仅验证构建及安全拒绝。 |

写入目前支持本地、大小写不敏感且具备所需内核能力的 APFS/HFS+ 卷。可在 **目录与规则** 查看当前目录的读、预览和写入能力。跨卷、其他文件系统或无法启动系统写入沙箱时，会拒绝执行。批次逐项执行并持久化结果，待核实路径会暂停后续整理。撤销后本插件创建的空分类目录可能仍保留。

出现 `SFB_SANDBOX_UNAVAILABLE` 时，可继续扫描、查重和生成预览。同一 macOS 版本的独立 DSH Host 与受限宿主可能得到不同的探测结果。插件只在系统写入隔离通过自检时执行移动。

```sh
npm run typecheck
npm test
SFB_TEST_WRITES=1 npm test         # macOS，允许测试子进程启用系统沙箱
node test/benchmark.mjs            # 10,000 文件扫描基准
node test/cross-volume.mjs         # macOS，创建并卸载临时测试磁盘镜像
node test/dsh-smoke.mjs /path/to/dsh "$PWD/dsh-smart-file-butler-1.0.0-rc.2.tgz"
```

需要完整浏览器验证时，额外设置 `SFB_TEST_BROWSER=1`。用 `SFB_PLAYWRIGHT` 指向可用的 Playwright 模块，用 `SFB_CHROME` 指向本机 Chrome 可执行文件。该测试在独立 DSH 配置和临时目录中验证登录保护、目录能力检测、备份、审批、移动及撤销。设置 `SFB_TEST_CORRUPT=1` 可验证数据库损坏后的只读诊断和备份恢复。两种模式都使用测试文件。

[实现、配置与验收范围](docs/implementation.md)
