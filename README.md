# 拾穗 RSS

极简桌面端 RSS 阅读器，支持 Windows。订阅、阅读、全文，一步到位。

拾穗没有账号、没有算法推荐、没有云端——你的订阅和阅读记录全部保存在本机，抓取的每一篇文章都尽量以完整正文呈现。

## 功能

### 订阅管理

- **单个添加**：填写订阅链接即可；支持填写**简介**（选填，不限字数）与**博主邮箱**（选填）。填博客主页地址也可以，应用会自动发现页面里的 RSS/Atom 地址。
- **批量添加**：每行一个链接，一次导入多个。
- **OPML 导入 / 导出**：支持分组嵌套的标准 OPML 文件，`text/title`、`description`、`htmlUrl` 分别对应应用内的订阅名称、简介与站点链接。
- **修改与删除**：订阅源悬停出现编辑（铅笔）与删除按钮；修改链接时已抓取的文章保留，重复或非法链接会被拒绝。

### 阅读体验

- **三栏布局**：订阅源 / 文章列表 / 阅读页；未读计数、收藏、全文搜索。
- **格式完整渲染**：标题、列表、引用、代码块、表格（宽表格横向滚动）、图片、音视频（自动加控件）各有对应排版；Markdown 原文的订阅源自动转换为 HTML（GFM）。
- **自动抓取全文**：订阅源只有摘要时，打开文章自动用 [Readability](https://github.com/mozilla/readability) 抓取整篇正文，也可手动重试。
- **人机验证应对**：抓取命中火山引擎、Cloudflare 等人机验证页时，自动改用内置浏览器渲染并等待验证通过，不会把验证页文字误当正文；无法通过时明确提示去原文阅读。
- **编码识别**：GB2312/GBK/GB18030 等编码自动解码，中文源不乱码；正文内相对图片与链接地址自动转为绝对地址。
- **键盘操作**：`↑` `↓` 或 `j` `k` 在文章间移动。
- **深浅色主题**：跟随系统自动切换。

### 邮件分享

- 阅读页右上角点击信封图标，即可给当前文章的博主写邮件（收件人取订阅源里填写的博主邮箱，未填写则无法发送）。
- 首次使用需在「邮箱设置」中填写 QQ 邮箱与 SMTP 授权码，经 `smtp.qq.com:465`（SSL）直发。授权码仅保存在本机数据库，不会离开主进程，也不会上传到任何服务器。

### 自动更新

- 每天 **23:00~24:00** 自动刷新全部订阅源一次；错过窗口（如电脑关机）会在下次启动时自动补刷。
- 支持条件请求（ETag / Last-Modified），订阅源无更新时零流量跳过。

## 安全

- 抓取前校验 URL：仅允许 http/https，DNS 解析后拒绝环回、私有与保留地址，重定向逐跳复检。
- 解析不可信 XML（订阅源与 OPML）前拒绝 DOCTYPE/ENTITY 声明，防 XXE。
- 正文经白名单清洗：移除脚本、内联事件与 `javascript:` 链接，仅保留正文排版所需标签；外链一律在新窗口以系统浏览器打开。
- 数据库全部查询使用参数绑定。

## 技术栈

| 层 | 选型 | 说明 |
|---|---|---|
| 桌面壳 | Electron 37 | 内置 Node 22，自带 `node:sqlite`，无需原生编译 |
| 抓取/解析 | rss-parser、cheerio、marked | RSS/Atom 解析、正文归一、Markdown 转 HTML |
| 全文提取 | @mozilla/readability、jsdom | 静态提取主路径 + 隐藏浏览器窗口兜底 |
| 存储 | node:sqlite（SQLite WAL） | 单文件数据库，位于用户数据目录 |
| 邮件 | nodemailer | QQ 邮箱 SMTP |
| 前端 | 原生 HTML/CSS/JS | 零构建、零框架 |

## 开发与运行

```bash
git clone <仓库地址>
cd <项目目录>
npm install
npm start        # 启动应用
```

## 打包

```bash
npm run dist
```

产物位于 `dist/`：

- `拾穗 RSS Setup <版本>.exe` —— 安装向导，可自行选择安装目录（默认指向 `D:\shisui`），并创建桌面与开始菜单快捷方式；
- `dist/win-unpacked/拾穗 RSS.exe` —— 免安装绿色版。

## 常见问题：安装时下载 Electron 失败

`npm install` 阶段 electron 的安装脚本需要下载平台二进制文件。仓库已内置 `.npmrc`，自动使用国内镜像（npmmirror）下载 Electron 与打包工具链，**正常情况下直接 `npm install` 即可，无需任何配置**。

若网络仍异常（如公司代理拦截 HTTPS 导致证书报错），可手动指定镜像环境变量：

**PowerShell：**

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
npm install
```

若之前安装失败过，先删除 `node_modules` 目录再重试。国际用户如偏好官方源，删除项目根目录的 `.npmrc` 文件即可。

## 测试

```bash
npm run test:store       # 存储层：订阅源增删改查、级联删除、邮箱配置（25 项）
npm run test:scheduler   # 调度器：23 点窗口、补刷、去重（9 项，注入假时钟）
npm run test:opml        # OPML 导入链路：解析、实体反转义、DOCTYPE 拒绝、落库对应（16 项）
npm run test:challenge   # 人机验证页识别（6 项，含真实站点验证）
npm run smoke            # Electron 启动冒烟测试
npm run content          # 正文渲染完整性：白名单清洗断言 + 截图（16 项）
```

## 数据位置

- **安装版**：数据库随安装目录走 —— 位于 `<安装目录>\data\shisui\shisui.db`（例如装在 `D:\shisui`，数据库就在 `D:\shisui\data\shisui\shisui.db`；SQLite，WAL 模式）。卸载程序时数据目录会保留。
- **开发模式**（`npm start`）：数据库在 `%APPDATA%/shisui-rss/shisui/shisui.db`。
- 表结构：`feeds`（订阅源，含简介与博主邮箱）、`articles`（文章、全文、已读、收藏）、`meta`（调度时间戳、邮箱配置）

## 目录结构

```
src/
├── main/
│   ├── main.js             # 入口：窗口、IPC、打包/测试模式
│   ├── fetcher.js          # 抓取：SSRF 防护、字符集识别、Markdown 转换、Feed 自动发现
│   ├── opml.js             # OPML 解析
│   ├── store.js            # SQLite 存储层（全部参数绑定）
│   ├── scheduler.js        # 每日 23 点窗口调度
│   ├── extractor.js        # 全文抓取（fetch+jsdom → 隐藏浏览器兜底）
│   └── extract-preload.js  # 隐藏窗口内运行 Readability
├── preload.js              # contextBridge API
└── renderer/
    ├── index.html
    ├── style.css           # 暖纸底 + 墨绿点缀 + 衬线正文的纸质风格
    └── app.js              # 渲染层逻辑（含正文白名单清洗）
build/icon.ico              # 应用图标
scripts/                    # 测试脚本
subscriptions.opml          # 示例订阅包（8 个已验证可用的源）
```

## 已知限制

- 仅支持 Windows（macOS/Linux 未测试，理论上可通过调整打包配置支持）。
- 少数强人机验证站点（如强制滑块验证）无法自动抓取全文，应用会提示改用原文阅读。
- 36氪等站点的 feed 必须使用 `www.` 前缀域名，裸域名会返回反爬页面。

## 许可证

[MIT](LICENSE)
