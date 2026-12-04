# dsh-smart-file-butler

面向 DeepSeek Harness 的智能本地文件管家。当前版本为 **0.1.0 开发版**，提供目录授权、扫描、规则分类、重复文件检测、元数据搜索和只读整理预览。

## 构建与验证

需要 Node.js 22.13 或更高版本、npm 和平台 C 编译器。macOS 可使用 Xcode Command Line Tools。Linux 源码适配需要提供 `statx` 挂载标识的内核及系统头文件，以及可用的 `/proc/self/fd`。

```sh
npm ci
npm test
npm run typecheck
```

在 DSH `0.2.2-rc.5` 中加载开发版本：

```sh
dsh web --patch ./cordis.dev.yml
```

构建并安装到指定 DSH 配置：

```sh
npm pack
dsh plugin --profile web add ./dsh-smart-file-butler-0.1.0.tgz
dsh web
```

归档内的原生适配器与构建机器的平台及架构绑定。在其他平台使用源码重新构建。开发版的 `package.json` 标记为私有包。

## 目录授权与使用

从本地终端显式授权一个业务目录：

```sh
node dist/cli.js authorize "$HOME/Downloads" --max-depth 6 --exclude '缓存/**'
node dist/cli.js roots
node dist/cli.js scan <目录ID>
node dist/cli.js classify <扫描ID>
node dist/cli.js duplicates <扫描ID>
node dist/cli.js plan <扫描ID>
node dist/cli.js show-plan <计划ID>
node dist/cli.js revoke <目录ID>
```

安装包也提供 `smart-file-butler` 命令。用 `--help` 查看选项。授权默认供本地 CLI 使用。如果希望 DSH 模型可以查看文件名、相对路径、大小、时间和哈希等元数据，授权时加入 `--share-metadata`。使用云端模型时，请把这些元数据视为会随工具结果发送给当前模型服务的数据。插件只在本机读取文件签名和计算哈希，工具结果中没有文件正文或绝对路径。

启用模型元数据访问后，可以在 DSH 中输入「列出文件管家已授权的目录，按类型生成整理预览，同时检查重复文件」。模型工具支持列出目录 ID、扫描、查询与取消扫描、分类、重复检测、生成与查看预览和搜索。工具以授权 ID 寻址，目录授权由本地 CLI 管理。

重命名预览示例：

```sh
node dist/cli.js plan <扫描ID> --mode rename --ext jpg --template '{date}_{seq}'
```

`{date}`、`{year}`、`{month}` 取文件修改时间的 UTC 日期。开发版没有提取拍摄日期或文档标题。使用 `{title}` 时预览会显示跳过原因。

## 自定义规则与配置

`node dist/cli.js rules ./rules.json` 校验并替换规则集。单独运行 `rules` 可查看。规则按整数优先级从高到低匹配，同优先级的冲突动作会标记并跳过。可按扩展名、文件名通配式、来源子目录、文件名关键词、大小、修改时间、MIME 和文件类别筛选。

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

动作字段为 `directory`（相对目录）、`rename`（模板）、`category`（内置类别）和 `skip`。`node dist/cli.js defaults` 可查看默认排除名称与参数。插件配置可在 Cordis patch 的 `config` 中设置。

| 配置 | 默认值 |
| --- | --- |
| `enabled` | `true` |
| `stateDir` | `$SFB_STATE_DIR`，否则为 `~/.dsh-smart-file-butler` |
| `maxDepth` | `6`，0 表示仅根目录的直接子项 |
| `maxFiles` | `100000`，含本次遍历的目录项 |
| `planTtlSeconds` | `600` |

CLI 可用 `--state-dir` 或 `SFB_STATE_DIR` 指向同一 SQLite 数据目录。授权、索引、规则及有效预览可跨重启读取。撤销授权会移除其扫描索引和预览。数据库需为当前用户私有文件，启动时检查完整性和版本。授权有效性以根目录设备号和 inode 校验。扫描拒绝链接及子挂载，跳过内置敏感位置，文件名冲突按大小写和 Unicode 规范化检查。

## 验证范围

| 环境 | 支持状态 |
| --- | --- |
| macOS Apple Silicon / Node.js 24.13.0 / DSH 0.2.2-rc.5 | 11 项本地测试通过，源码 overlay 与 Bundle 加载通过 |
| Linux | 提供源码适配，待实际运行验收 |
| Windows | 待实现安全文件系统适配 |

DSH 冒烟测试使用独立的临时配置、SQLite 数据库和测试文件，无需模型账号。在项目根目录运行：

```sh
node test/dsh-smoke.mjs /path/to/dsh
node test/dsh-smoke.mjs /path/to/dsh "$PWD/dsh-smart-file-butler-0.1.0.tgz"
```

本阶段的交付范围止于整理预览。可信人工审批、批量移动和改名、操作日志、撤销及恢复、DSH Web 管理界面属于后续验收阶段。这里只读能力指用户文件，插件会写入自己的 SQLite 状态目录。
