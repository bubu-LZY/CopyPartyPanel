# CopyParty 面板

[![在线静态版](https://img.shields.io/badge/GitHub%20Pages-在线静态版-0071e3?style=flat-square)](https://bubu-lzy.github.io/CopyPartyPanel/)
[![Windows 安装程序](https://img.shields.io/badge/Windows-安装程序-34c759?style=flat-square)](https://github.com/bubu-LZY/CopyPartyPanel/releases)
[![版本](https://img.shields.io/badge/version-1.0.0-6e6e73?style=flat-square)](https://github.com/bubu-LZY/CopyPartyPanel/releases)
[![内核](https://img.shields.io/badge/copyparty-v1.20.29-6e6e73?style=flat-square)](https://github.com/9001/copyparty/releases/tag/v1.20.29)

> **在线体验**：[https://bubu-lzy.github.io/CopyPartyPanel/](https://bubu-lzy.github.io/CopyPartyPanel/)
>
> **下载 Windows 安装包**：[Releases 页面](https://github.com/bubu-LZY/CopyPartyPanel/releases) · `CopyPartyPanel-Setup-1.0.0.exe`

---

## 程序介绍

**CopyParty 面板**是基于 [copyparty v1.20.29](https://github.com/9001/copyparty/releases/tag/v1.20.29)（MIT License）封装的 Windows 图形化文件共享管理端。它把命令行工具变成了一个常驻系统托盘、带 macOS 纯色扁平风格管理界面的桌面程序：安装后自动以管理员权限运行，打开「共享内容」选好文件夹与协议，点一下「保存并应用」，就能把文件分享给同一 Wi-Fi 下的手机 / iPad、Windows 电脑，或者接入同一虚拟局域网的异地设备。

管理面板只监听本机 `127.0.0.1`（39230–39240 自动选空闲端口），带随机 `X-Panel-Token` 鉴权，不向任何外部服务器上传你的文件或配置。

本项目同时提供 **[GitHub Pages 在线静态版](https://bubu-lzy.github.io/CopyPartyPanel/)**——它是本程序管理界面的浏览器版本，用于在线预览交互与配置思路。在线版**不访问本地磁盘、不连接后端、不发起任何网络请求**，所有配置、示例链接、二维码与日志**仅保存在当前浏览器内存中**，刷新或关闭页面即清空。

---

## 界面预览

<table>
  <tr>
    <td align="center"><a href="screenshots/01-overview.png"><img src="screenshots/01-overview.png" width="560" alt="共享总览与扫码连接"></a><br><b>共享总览</b>：运行状态、示例地址与二维码</td>
    <td align="center"><a href="screenshots/02-share.png"><img src="screenshots/02-share.png" width="560" alt="多文件夹共享配置"></a><br><b>共享内容</b>：多文件夹独立配置与启停</td>
  </tr>
  <tr>
    <td align="center"><a href="screenshots/03-connect.png"><img src="screenshots/03-connect.png" width="560" alt="连接与分享"></a><br><b>连接与分享</b>：全部协议地址与一键复制</td>
    <td align="center"><a href="screenshots/04-access.png"><img src="screenshots/04-access.png" width="560" alt="权限与安全"></a><br><b>权限与安全</b>：按文件夹设置权限与访问密码</td>
  </tr>
</table>

> 以上为 macOS 纯色扁平风格的左右结构界面：左侧目录导航，右侧对应内容，卡片等高对齐。图片展示的是在线静态版的示例界面，桌面版布局一致。

---

## 功能介绍

### 1. 多文件夹，各自独立配置（v2）

- 最多添加 **32 个共享文件夹**，每个文件夹独立设置：启用 / 停用、共享方式、权限、SMB 共享名、允许匿名 SMB。
- 每个文件夹可单独勾选 **网页 / WebDAV / FTP** 与/或 **Windows 原生 SMB**，两者互不干扰。
- 典型混合场景：磁盘根目录 `D:\` 只开 WebDAV / 网页（只读），其下某个子目录只开 SMB（读写、允许匿名），同时生效、互不影响。
- 已保存配置下，每个文件夹的「启用」开关**立即生效**；所有网页类文件夹停用后自动切换为纯 SMB 模式，**不再启动 copyparty 进程**。
- 支持磁盘根目录（如 `D:\`）；`D:` / `D:/` / `d:\` 会自动规范化为 `D:\`。多个网页类文件夹自动分配独立挂载名，避免同名目录冲突。

### 2. 局域网 / 组网 / 两者同时开启

- 自动枚举本机网卡，共享范围支持三种：
  - **局域网共享**：同一 Wi-Fi 或路由器下的设备直接访问；
  - **组网共享**：通过 Tailscale / ZeroTier / EasyTier 等虚拟网卡跨网络访问；
  - **局域网 + 组网（同时开启）**：同时监听两张网卡，生成两组示例地址，局域网与异地设备都能连。
- **组网优先走 P2P 直连**：面板只负责绑定虚拟网卡地址，链路（直连 / 中继）由组网客户端决定；Tailscale / ZeroTier 等默认优先打洞建立 P2P 直连，仅在直连失败时回落中继。

### 3. 全协议支持，含 Windows 原生 SMB

| 协议 | 说明 |
| --- | --- |
| HTTP / HTTPS | 浏览器直接打开，上传、预览、下载（HTTPS 使用自签证书） |
| WebDAV | 映射为资源管理器网络磁盘（依赖 HTTP 或 HTTPS） |
| FTP / TFTP | 传统客户端与路由器 / 开发板等嵌入式设备 |
| **SMB（Windows 原生）** | 固定 TCP 445，自动放行防火墙，iPad「连接服务器」与 Windows 资源管理器可直接访问 |

- 开启 SMB 后由面板自动创建 Windows 原生共享并放行防火墙 TCP 445（所有配置文件，组网网卡同样生效），停止共享 / 退出 / 卸载时自动移除全部自建共享。
- SMB 共享名留空自动生成：根目录为 `CopyParty-D`，其他为 `CopyParty-<目录名>`，重名自动追加 `-2` / `-3`；也可手动指定。
- **允许匿名 SMB（按文件夹单独开关）**：一键配置 Guest、注册表策略、`NullSessionShares`、安全策略与 NTFS ACL；关闭 / 停止 / 卸载 / 失败时按原始值全量回滚。仅建议在可信网络开启。
- 权限按文件夹 `permissions` 是否含写操作推导为 SMB 只读（`ReadAccess`）或读写（`ChangeAccess`）。

### 4. 快速连接与分享

- 为每个可用端点生成二维码，一键复制示例链接；密码保护时自动拼接访问凭据。
- 一键复制完整分享信息（地址、协议、密码、权限），局域网与组网地址分别标注。
- SMB 端点提供 `smb://<IP>/<共享名>` 与 Windows UNC 路径 `\\<IP>\<共享名>` 一键复制。
- iPad / iPhone：「文件 → 连接服务器」输入 `smb://<IP>/<共享名>`；Windows 资源管理器地址栏输入 `\\<IP>\<共享名>`。

### 5. 权限快速设置

- 先选择文件夹，再用「只读浏览 / 仅上传 / 上传下载 / 读写管理 / 完全管理」预设一键切换，并可逐项微调浏览下载、上传、移动、删除、管理面板、隐藏文件。
- 访问密码对所有网页类文件夹统一生效；SMB 使用本机 Windows 账户登录（或启用匿名），**不使用**面板访问密码。

### 6. 托盘常驻与系统集成

- 任务栏右侧托盘常驻：打开管理面板、打开共享页面、复制链接、启动 / 停止、开机自启、打开共享文件夹、打开数据目录、退出。
- 默认以管理员权限启动（UAC 自提权），保证 SMB、匿名策略与防火墙一键配置；可用 `--no-elevate` 跳过。
- 单实例互斥量、Job Object 子进程回收、防火墙规则自动修复、可选登录自启（计划任务 `CopyPartyPanel`，失败回退 HKCU Run）。

---

## 下载与安装

| 文件 | 说明 |
| --- | --- |
| [CopyPartyPanel-Setup-1.0.0.exe](https://github.com/bubu-LZY/CopyPartyPanel/releases/download/v1.0.0/CopyPartyPanel-Setup-1.0.0.exe) | Windows 安装程序（含 copyparty v1.20.29 内核，约 27.8 MB） |
| [CopyPartyPanel-1.0.0-src.zip](https://github.com/bubu-LZY/CopyPartyPanel/releases/download/v1.0.0/CopyPartyPanel-1.0.0-src.zip) | 完整源代码与构建素材打包（约 13.3 MB） |

安装程序默认安装到 `C:\Program Files\CopyPartyPanel`，需要管理员权限；安装完成后自动放行 `CopyParty Panel (copyparty.exe)` 与 `CopyParty Panel (SMB 445)` 两条入站防火墙规则。卸载时会停止程序、移除全部自建 SMB 共享并回滚匿名访问策略。

**快速上手**：

1. 运行安装程序，完成后托盘出现 CopyParty 图标，自动打开管理面板；
2. 在「共享内容」添加文件夹，按需勾选「网页 / WebDAV / FTP」与/或「SMB 网络共享」，可自由组合多个文件夹；
3. 在「共享范围」选择局域网、组网或两者同时开启；
4. 在「协议与端口」「权限与安全」按需调整协议、端口、权限与访问密码；
5. 点击「保存并应用」，到「连接与分享」扫码或复制地址发给对端设备。

---

## 在线静态版

**[打开 GitHub Pages 在线静态版](https://bubu-lzy.github.io/CopyPartyPanel/)**

在线静态版位于本仓库 `docs/`，由 GitHub Pages 直接托管，是桌面管理界面的浏览器模拟版本：

- 与桌面版一致的多文件夹、共享范围、协议端口、权限、连接分享与日志界面；
- 地址、二维码、分享信息均为**示例数据**，不会真正连接到你的电脑；
- **不存在任何后端接口**，页面不发起网络请求、不读写磁盘、不使用 `localStorage` / `Cookie` / `IndexedDB`；
- 所有配置、密码、模拟日志**仅保存在当前标签页的 JavaScript 内存中**，刷新或关闭页面即清空；
- 需要真实共享本机文件时，请安装上方的 Windows 桌面版。

---

## 常见问题

**Q：为什么浏览器左上角会出现一个「译」字图标？**
A：那是浏览器自带翻译扩展或翻译功能生成的页面浮标，不是本程序的按钮。可以在浏览器设置中关闭「自动翻译」，或右键该浮标选择不翻译本页。

**Q：iPad「文件 → 连接服务器」该填什么？**
A：填 SMB 协议地址 `smb://<电脑IP>/<共享名>`（例如 `smb://192.168.1.24/CopyParty-共享`）。登录时输入的是 **Windows 本机账户与密码**（或微软账户邮箱与密码），不是面板里的「访问密码」；若该文件夹已开启「允许匿名 SMB」，则可选择访客免密访问。端口固定 445，由安装程序自动放行。

**Q：组网时能通过 SMB 访问吗？走的是 P2P 直连吗？**
A：可以。Windows `LanmanServer` 在所有网卡监听 445，防火墙规则对所有配置文件生效；组网模式下会同时给出 `smb://<组网IP>/<共享名>`。链路直连或中继由组网工具决定，Tailscale / ZeroTier 等默认优先 P2P 直连。

**Q：在线静态版会保存我填写的文件夹路径或密码吗？**
A：不会。在线版不调用任何存储接口，也不向任何服务器发送数据；所有输入只存在于当前页面的内存中，刷新即消失。

---

## 仓库结构

```
app/                 Python 后端（仅标准库 + cryptography + pystray/Pillow）
  main.py            入口：托盘、单实例、提权、命令行参数
  backend.py         状态机：copyparty 参数、SMB 与匿名策略编排、启动/停止/日志
  api.py             管理面板 HTTP 服务（127.0.0.1 + X-Panel-Token）
  network.py         网卡枚举与局域网/组网分组、端口占用检测
  certs.py           自签 TLS 证书
  winutil.py         Windows 系统能力封装（防火墙、SMB、提权、自启、剪贴板等）
  smb_script.py      多 SMB 共享与匿名系统策略 PowerShell 脚本源
  utils.py           路径与配置工具
web/                 桌面版前端（原生 HTML/CSS/JS，无构建步骤）
docs/                GitHub Pages 在线静态版（纯浏览器内存）
assets/              图标与 logo
packaging/           PyInstaller 入口、版本信息与 spec
installer/           Inno Setup 安装脚本与向导素材
scripts/             开发服务器与素材生成脚本
dist/                发布产物（安装程序 exe 与源码 zip）
vendor/copyparty.exe 上游冻结版可执行文件
```

## 构建

构建机需要 Windows 10/11 x64、Python 3.11 64 位（`pyinstaller pystray pillow cryptography`）与 Inno Setup 7：

```bat
py -3.11 -m PyInstaller --noconfirm --clean packaging\CopyPartyPanel.spec
copy /Y vendor\copyparty.exe dist\CopyPartyPanel\
"C:\Program Files\Inno Setup 7\ISCC.exe" installer\CopyPartyPanel.iss
```

开发调试可运行 `py -3.11 scripts/dev_server.py --start --port 39230 --data <临时目录>`。

## 许可证与致谢

- 本面板封装代码：MIT License（见 [LICENSE](LICENSE)）
- 上游 [copyparty](https://github.com/9001/copyparty)：MIT License，Copyright (c) 2019 ed
- 二维码生成 `web/vendor/qrcode.js`：qrcode-generator by Kazuhiko Arase，MIT License
