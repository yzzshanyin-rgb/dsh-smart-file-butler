# dsh-smart-file-butler

面向 DeepSeek Harness 的智能本地文件管家。支持目录授权、扫描、分类、查重、搜索和整理预览。在支持写入沙箱的本地卷上，可经人工确认批量移动、重命名及撤销。

## 安装

npm 安装包面向 **Apple Silicon（macOS 14 或更新版本）**，支持 DSH **0.2.2-rc.5** 及 **0.3.0-rc.2 起的 0.3.0 预发布版与 0.x 正式版**（已在 `0.3.0-rc.5`、`0.3.0-rc.4`、`0.3.0-rc.3`、`0.3.0-rc.2`、`0.2.2-rc.5` 验证）。

```sh
dsh plugin --profile web add dsh-smart-file-butler@1.2.2
dsh web
```

如果 DSH 提示旧包不兼容，请在原配置中选择 **1.2.2**。市场尚未同步时，Web 用户可以执行上面的命令。Desktop 用户可在插件管理中按 npm 包名安装 `dsh-smart-file-butler@1.2.2`。无需为旧版添加兼容性例外。升级前请先核实未完成的批次，保留原状态目录。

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
node scripts/verify-release.mjs ./dsh-smart-file-butler-1.2.2.tgz
dsh plugin --profile web add ./dsh-smart-file-butler-1.2.2.tgz
dsh web
```

使用 DSH 启动时给出的本机登录链接。进入 DSH 后选择 **智能文件管家**，或在同一地址和端口打开 **`/smart-file-butler`**，例如 `http://127.0.0.1:3080/smart-file-butler`。npm 发布包只包含 macOS Apple Silicon 原生适配器。Linux 用户从源码加载只读版时，用 `npm ci --force` 安装锁定的开发依赖，再执行 `npm run build` 和上面的 Cordis overlay 命令。

## 整理与撤销

1. 在 **目录与规则** 添加需要整理的文件夹。目录默认只读。开启 **允许人工审批后整理** 可为该目录授权写入。
2. 在 **扫描与分类** 开始扫描，查看分类依据、错误与索引结果。扫描中可取消。点击分类、**大文件 ≥ 100 MiB** 或 **空文件** 可叠加筛选，再次点击可取消。也可以填写筛选条件，按回车查找。**只预览匹配的文件** 包括所有匹配页，扩大到整次扫描需另行确认。部分扫描只覆盖已读取的文件。
3. 在 **整理预览** 选择分类方式或命名模板。在本地普通预览中点击 **按原范围生成** 可更换模板，沿用原扫描和筛选范围。新预览不会沿用手工编辑、选择与审批。要改动范围，点 **重新选择范围**，核对条件后重新查找。查看原路径、目标路径和冲突。可以全选、取消选择、编辑目标并保存调整。每页最多编辑 25 项，切换页面前可以保存、放弃或继续编辑。只看冲突或已选项目不会改变全局选择。
4. 选择 **确认执行**，核对确认框中的目录、来源、所有已选项的数量和总大小。按 Esc 可以取消。文件管家会重新核验源文件与实际目标并报告每个操作的结果。
5. 在 **操作历史** 查看失败明细、导出 JSON 报告，或为已成功项生成撤销预览。恢复也需要确认。占用的原位置不会被覆盖。

**异常恢复** 页可核对中断批次的源与目标、为确认未执行的项目生成新预览，以及创建和校验 SQLite 备份。数据库损坏时，页面进入只读诊断模式。选定备份恢复并重启 DSH 后，请在 **目录与规则** 重新确认只读访问，再核对历史和磁盘状态。恢复保留原数据库和日志，实际文件保持原位。

遇到待办时，先核实原位置和目标。已确认未执行的项可重新预览或放弃整理。仅当原位置仍是同一文件但指纹改变、目标缺失且其余检查通过，才提供人工核对入口。人工结案保留原证据，不计成功，相关目录要重新扫描。

**重复文件** 使用文件大小分组和流式 SHA-256 校验。可以停止任务，完成后可查看所有分组涉及的路径数和理论冗余，分组和组内路径均可翻页。部分扫描或校验失败时，仅统计已核验文件。结果只读，理论冗余与磁盘实际可释放空间可能不同。报告列出建议保留项，并按物理文件身份扣除硬链接的重复占用。索引可按文件名、分类、扩展名、目录、大小和修改时间筛选。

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

排除目录可以写成 `缓存/` 或 `缓存/**`，扫描会跳过整个目录。为保护私钥，所有 `.key` 文件均默认排除，包括使用这个扩展名的 Keynote 文稿。

自定义规则可按扩展名、文件名、关键词、目录、大小、修改时间、MIME 和类别匹配，动作包括移动、改名、指定类别和保留原位。优先级相同而动作不同的规则会产生冲突提示。首次可通过 `node dist/cli.js rules ./rules.json` 导入。修改已有规则前，先用 `node dist/cli.js rules` 获取 `rulesRevision`，核对差异后使用 `node dist/cli.js rules ./rules.json --expected-revision <版本>`。目录和全局规则均有并发版本保护。调整写入、共享或 AI 级别后可继续浏览原扫描。调整深度或排除项需要重新扫描。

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
| macOS Apple Silicon / DSH 0.2.2-rc.5 及 0.3.0-rc.2 起的 0.3.0 预发布版与 0.x 正式版（已在 0.3.0-rc.5、0.3.0-rc.4、0.3.0-rc.3、0.3.0-rc.2、0.2.2-rc.5 验证） | 支持扫描及预览。写入和撤销取决于目录能力检查，受限宿主可能禁止启用系统写入沙箱。macOS 27.0.1 验证了两种状态。 |
| Linux | 可从源码构建与加载只读版，依赖 `statx` 和 `/proc/self/fd`。当前 npm 分发包仅兼容 macOS arm64。 |
| Windows | 当前缺少文件系统适配，仅验证构建及安全拒绝。 |

写入目前支持本地、大小写不敏感且具备所需内核能力的 APFS/HFS+ 卷。可在 **目录与规则** 查看当前目录的读、预览和写入能力。跨卷、其他文件系统或无法启动系统写入沙箱时，会拒绝执行。批次逐项执行并持久化结果，待核实路径会暂停后续整理。发生目标冲突或撤销后，本插件创建的空分类目录可能仍保留。多硬链接文件仅支持读取和查重，预览会明确标记。写入前会核对父目录身份、名称、原名恢复及规范化字节预算。

### 升级与本地数据

首次使用新版前先停止整理，核实中断批次并退出旧宿主。使用同一状态目录执行 `node dist/cli.js roots` 可在启动网页前完成升级。升级到 SQLite schema 4 时会备份非空旧库，并在单事务中回填索引和处理关系。大库请预留维护时间和磁盘空间。升级后有新操作时请保留数据库及日志，先核对磁盘，避免用旧备份覆盖新记录。

中断后可从 **异常恢复** 重新预览确认未执行的项目。重试沿用原批次目标，不重新套用新规则。请核对目标后重新审批。已消费的审批在当前会话中只能查询原批次。

在 **目录与规则 → 扫描索引容量** 可查看索引日期、数量和估算占用。清理需要确认，使用中的索引会保留。文件、操作证据和隐私标记不会随索引清理删除。

Web AI 在本机展示本次真实字段、接收主机和模型。L1 仅含扩展名、大小和修改时间。L2 还可携带非受保护名称和相对路径。L3 使用基础字段、可提取标题或最多 800 字符的片段，省略名称和相对路径字段。正文仍可能含敏感信息。变更字段后需要再次核对，每次发送许可限当前会话使用一次，60 秒失效。

出现 `SFB_SANDBOX_UNAVAILABLE` 时，可继续扫描、查重和生成预览。同一 macOS 版本的独立 DSH Host 与受限宿主可能得到不同的探测结果。插件只在系统写入隔离通过自检时执行移动。

```sh
npm run typecheck
npm test
SFB_BENCH_CI=1 SFB_BENCH_QUERY=1 node test/benchmark.mjs
node test/roundtrip.mjs            # macOS 临时 APFS/HFS+ 镜像
SFB_TEST_WRITES=1 npm test         # macOS，允许测试子进程启用系统沙箱
node test/benchmark.mjs            # 10,000 文件扫描基准
node test/cross-volume.mjs         # macOS，创建并卸载临时测试磁盘镜像
node test/dsh-smoke.mjs /path/to/dsh "$PWD/dsh-smart-file-butler-1.2.2.tgz"
node test/dsh-desktop-smoke.mjs "$PWD/dsh-smart-file-butler-1.2.2.tgz"  # 本机 Desktop 0.3.0-rc.5，临时配置
```

需要完整浏览器验证时，额外设置 `SFB_TEST_BROWSER=1`。用 `SFB_PLAYWRIGHT` 指向可用的 Playwright 模块，用 `SFB_CHROME` 指向本机 Chrome 可执行文件。该测试在独立 DSH 配置和临时目录中验证登录保护、目录能力检测、备份、审批、移动及撤销。设置 `SFB_TEST_CORRUPT=1` 可验证数据库损坏后的只读诊断和备份恢复。两种模式都使用测试文件。

[实现、配置与验收范围](docs/implementation.md)
