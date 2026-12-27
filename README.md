# 面试演练室 · Interview Studio

**面试演练室** 是一个 DeepSeek Harness（dsh）插件。面试前，用简历和岗位要求生成每日计划，做一场针对这个岗位的模拟面试。面试后，点转写稿里的时间戳回听原话，把没答好的追问留到下一轮练。

[安装](#安装) · [使用](#使用) · [录音复盘](#录音复盘) · [聊天命令](#聊天命令) · [数据与隐私](#数据与隐私) · [常见问题](#常见问题)

![面试演练室概览，左侧为 dsh 入口，右侧展示当前简历、备战进度、最近模拟面试和待攻克的薄弱点](docs/screenshots/overview.jpg)

*本文截图来自 dsh Web 0.3.0-rc.5 中运行的插件 0.9.4。岗位、简历、评估和对话均为演示数据，录音由示例台词合成，转写稿按台词准备。*

## 安装

桌面端和 Web 端各有独立的插件配置。在终端里运行与你使用的环境对应的命令即可。

使用 **桌面端** 时，先启动一次 DeepSeek Harness，让它初始化配置。完全退出应用，运行下面的命令，再重新打开。

```sh
dsh plugin --profile desktop add github:cl920401/interview-studio
```

使用 **Web 端** 时，在运行 dsh 的机器上执行下面的命令，然后重启 Web 服务。

```sh
dsh plugin --profile web add github:cl920401/interview-studio
```

在左侧栏「工作区」上方找到 **面试演练室**。要让助手分析资料或主持模拟面试，请先在 dsh 里选好模型。只有录音转写需要额外启用语音识别，手头只有面试笔记也可以复盘。

> **导入真实资料前**，先确认 dsh 的模型与语音识别提供方。文件保存在运行 dsh 的机器上，分析或转写仍可能使用云端服务。[查看数据与隐私](#数据与隐私)

## 使用

第一次使用可以只准备一份简历和一段招聘要求。下面以 Go 后端岗位为例，实际练习内容会随简历和目标岗位变化。

### 从岗位要求排出备战计划

1. 在「简历」里选择 PDF、DOCX、DOC、RTF、Markdown 或 TXT 文件。助手会整理出项目、技术栈和经历。首份简历默认设为当前简历，有多份时可手动切换。
2. 在「岗位 JD」粘贴招聘要求，也可以导入文档或岗位截图。打开分析结果，核对岗位要求和预测的考察重点。
3. 点击「生成准备大纲」，进入「备战」查看每日任务、押题提纲和项目讲述。完成一项就勾一项，进度会保留。

下图是一份三天计划。第一天画出重复下单的时序图，第二天推演 Redis 已预扣、订单却没写入时该怎么恢复，第三天做模拟面试。

![三天备战计划，展示每日任务、预计用时、关联知识点及完成 3 项后的 50% 进度](docs/screenshots/prep-plan.jpg)

首次整理或生成内容时，插件会自动创建并绑定一个工作会话。需要看助手的处理过程，可以在页头点「打开会话」。想换个会话继续，点「新建并改绑」。

### 按岗位做模拟面试

从岗位或备战详情点 **「针对性模拟面试」**，在聊天里依次练习自我介绍、技术栈问答、项目白板和设计题。也可以从「模拟面试」页直接新建。

结束后打开「评估」，对照「面试记录」看哪次追问没有答完整。下图中，候选人说清了重复下单的处理，还需要补上支付回调和超时关单同时发生的情况。

![模拟面试评估，显示四个环节的分数、技术范围、回答亮点和下一步练习](docs/screenshots/mock-review.jpg)

**只保留最近 3 次已完成的模拟面试记录。** 更早的完整记录会自动清理，已经提炼的薄弱点、题目和备战复盘会保留。

### 录音复盘

在「面试」页选择一种方式导入。

- **有录音或录像**，选择 M4A、MP3、WAV、MP4、MOV 等文件，确认「识别语言」（默认 `auto`），点「导入并开始转写」。识别到有效文字后，助手会整理对话并生成面试分析。
- **只有笔记**，粘贴文字或选择文档即可。若笔记包含完整问答，助手还可以整理出对话稿。

打开面试记录，点击「转写稿」中的时间戳就能跳到对应录音。图里点的是 **00:00:13**，面试官追问了两个请求几乎同时到达的情况。

![录音回听示例，播放器停在第 13 秒，下方是带可点击时间戳的面试官与候选人对话](docs/screenshots/recording.jpg)

时间范围来自音频切片，说话人由助手根据上下文推断。重要回答请对照录音核实。转写结果会显示有文字、空白和失败的片段数。没有有效文字时任务失败，保留原始识别报告供核查，不会自动整理。

点「重新转写」会重试失败和空白片段。只有录音内容、识别语言、提供方和切片边界一致时，才复用已有的有效片段。旧版转写清单无法验证片段来源，升级后首次重试会重新识别。请在整理命令发出前保持 dsh 客户端运行。

### 针对薄弱点练习

在「薄弱点」里按掌握情况、严重度或标签筛选。点 **「练这个」** 就能围绕原来的追问再答一遍。例如，同一条补偿消息投递两次，怎样让库存只加回一次？

![薄弱点练习页，列出库存回补和支付回调两道追问、相关证据、改进建议和练习入口](docs/screenshots/practice.jpg)

「题库」会根据当前简历、目标 JD 和薄弱点推荐题目。内置 [小林 coding 面试题](https://www.xiaolincoding.com/interview/) 的离线快照，收录于 2026-12-21，共 **25 个板块、1,696 道题**。

- 点开题干才显示参考答案。点击「补充到我的题库」「练这题」或标记掌握度，会将题目加入个人题库。
- 忽略题号后，题干唯一匹配时自动关联。同名有歧义或题干相似时，由你确认是否合并。升级后，旧版自动关联的同名歧义题会解除关联，保留个人提纲和面试证据。手动确认过的关联保持不变。
- 真题次数按不同的真实面试场次统计。同一场的多条引文只计一次，模拟和手动补充不计入真题。已练包括有练习记录的题，以及掌握度已标为一般或熟练的题。

## 聊天命令

在 dsh 聊天框输入命令。方括号表示可选参数，例如直接输入 `/weakness-drill 库存回补` 就能开始专项练习。

| 命令 | 用途 |
| --- | --- |
| `/resume-organize [简历 ID 或路径]` | 整理简历 |
| `/jd-analyze [JD ID 或路径]` | 分析岗位要求 |
| `/interview-prep [JD ID、备战 ID 或岗位]` | 生成或更新备战计划 |
| `/mock-interview [模拟 ID、JD ID、备战 ID 或岗位]` | 开始或继续模拟面试 |
| `/interview-organize [面试记录 ID]` | 根据录音识别结果或笔记复盘 |
| `/weakness-drill [薄弱点 ID 或主题]` | 练习指定问题，留空时优先练习待攻克项 |

## 数据与隐私

资料默认保存在 `~/Documents/dsh-interview-studio`。如果你从另一台设备访问 dsh Web，这个目录在运行 dsh 的主机上。

- 用 **「选择文件」** 导入时，插件会把原件复制到条目下的 `source/`。导入音频时若选 **「使用本机路径（高级）」**，插件只引用原文件，移动或删除它会影响回听。
- **录音转写**使用 dsh 的 `speechToText` 服务。未指定 `speechProvider` 时仅使用运行 dsh 的主机上的本地提供方。没有可用的本地提供方时会提示配置。使用云端识别需明确设置对应的 `speechProvider`，音频片段会发送给该提供方。
- **简历整理、岗位分析、对话整理、模拟和复盘**由 dsh 当前配置的模型完成。处理敏感资料前，请确认模型的数据处理方式。

<details>
<summary>目录结构与备份</summary>

```text
<dataDir>/
  resumes/     简历原文、我的简历
  jds/         岗位原文、JD 分析
  interviews/  面试笔记、原始识别、转写稿、面试分析和录音副本
  mocks/       模拟面试记录和评估
  preps/       准备大纲、每日计划、押题、项目讲述和复盘
  insights/    薄弱点、题库、练习日志和匹配记录
  settings.json  工作会话绑定
```

文档和进度主要以 Markdown、JSON 和 JSONL 保存。备份时复制完整数据目录，另行备份以路径引用的原始录音。这里不包括 dsh 自己管理的聊天历史。

</details>

## 兼容性

- **dsh 版本范围**为 `>=0.3.0-rc.4 <0.4.0-0`。桌面端已有 0.3.0-rc.5 验证记录，本文截图来自同版本 Web 端。
- **插件版本**为 `dsh-interview-studio@0.9.4`。上面的 GitHub 命令安装仓库默认分支。插件无需单独构建，也没有第三方运行时 npm 依赖。
- **macOS 和 Linux** 均可使用。纯文本导入不需要额外工具，文档解析、截图识别和音频解码按需配置。

<details>
<summary>macOS 和 Ubuntu / Debian 的可选依赖</summary>

macOS 优先使用 PDFKit 读取 PDF、Vision 识别 JD 截图、`afconvert` 解码音频。首次使用 Vision 需要 Xcode Command Line Tools 提供的 `clang`。旧版 DOC 使用 `textutil`。

Ubuntu / Debian 可按需要安装以下工具。

```sh
sudo apt-get update
sudo apt-get install -y ffmpeg poppler-utils tesseract-ocr tesseract-ocr-chi-sim tesseract-ocr-eng antiword catdoc
```

| 工具 | 用途 |
| --- | --- |
| `ffmpeg` | 解码常见音视频。16 kHz 单声道 PCM16 WAV 可直接读取 |
| `pdftotext`（`poppler-utils`） | 提取 PDF 文本，也可用 Python 的 `pypdf` 作为备用 |
| Tesseract 与中英文语言包 | 识别 JPG、PNG、WebP 等 JD 截图，实际格式支持取决于本机解码能力 |
| `antiword` 或 `catdoc` | 提取旧版 DOC 文本 |

</details>

## 常见问题

**终端提示找不到 `dsh`？** 如果你在 macOS 上把桌面应用装在「应用程序」目录，可以直接用应用内的命令行工具。例如，完全退出已初始化的桌面端后运行以下命令。

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add github:cl920401/interview-studio
```

**侧边栏没有入口？** 检查是否安装到了实际使用的 `desktop` 或 `web` 配置，重启对应应用或服务后，在「工作区」上方的全局面板或「更多」里查找。

**导入后显示「待补文本」？** 先检查文档能否提取文字。扫描版 PDF 可以换成带文本的版本，岗位截图识别不清时可直接粘贴招聘要求。

**录音无法转写？** 确认 dsh 已启用语音识别、提供方可用，且本机能解码该格式。音视频上传默认上限为 500 MB，文档和图片为 30 MB。超大录音可改用主机上的文件路径。

## 配置

<details>
<summary>更改数据目录、识别提供方和上传上限</summary>

在所用环境的 `cordis.patch.yml` 中添加或修改下列条目。默认目录为 `~/.dsh/profiles/desktop/` 或 `~/.dsh/profiles/web/`。如果设置了 `DSH_HOME`，请从该目录下的 `profiles/` 查找。修改后重启对应的 dsh 实例。

```yaml
- id: interview-workbench
  name: dsh-interview-studio
  config:
    dataDir: '~/Documents/interview-data'
    maxUploadMb: 200
```

| 参数 | 说明 |
| --- | --- |
| `dataDir` | 资料根目录。更换目录前先备份并复制原资料 |
| `speechProvider` | 指定 dsh 语音识别提供方 ID |
| `chunkSeconds` / `maxChunkSeconds` | 音频切片目标长度和上限，默认 20 秒和 24 秒 |
| `maxUploadMb` | 单个音视频上传上限，默认 500 MB |
| `pythonPath` | 用于运行 `pypdf` 的 Python 路径 |

</details>

## 开发与测试

```sh
node --test
node --check client.js
```

宿主入口为 [index.js](index.js)，界面由 [client.js](client.js) 加载。助手工具为 `interview_library`、`interview_prep` 和 `interview_insights`。内部 RPC 通道和技能沿用 `interview-workbench` 兼容标识。

[MIT 许可](LICENSE) · [题库索引](presets/xiaolincoding/index.json) · [题库生成脚本](scripts/build_xiaolincoding_presets.py)
