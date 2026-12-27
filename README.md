# CopyParty 面板 v1.0.0 — 源码与构建说明

基于 [copyparty v1.20.29](https://github.com/9001/copyparty/releases/tag/v1.20.29)（MIT License）封装的 Windows 图形化管理与托盘程序：
安装后常驻系统托盘并自动开启文件共享，附带一个只监听本机 `127.0.0.1` 的 Web 管理面板（Apple / macOS 纯色扁平风格，左侧目录 + 右侧单页内容），
并内置 **MCP 远程管理**（HTTP + stdio 双通道）与 **rclone / WinFsp 一键盘符挂载**。

## 下载与产物

- 安装程序：`CopyPartyPanel-Setup-1.0.0.exe` — [Release v1.0.0](https://github.com/bubu-LZY/CopyPartyPanel/releases/tag/v1.0.0)（约 50 MB，内含 copyparty、rclone 与 WinFsp 驱动 MSI，故不直接提交到 Git 仓库）
- 源码包：`CopyPartyPanel-1.0.0-src.zip` — 同页 Release 资产，或仓库 `dist/` 目录
- 在线静态版：<https://bubu-lzy.github.io/CopyPartyPanel/>

## 界面预览

| 共享总览与扫码连接 | 侧栏服务列表与共享内容 |
| --- | --- |
| ![共享总览](screenshots/01-overview.png) | ![共享内容](screenshots/02-share.png) |

| 连接与分享 | 权限与安全（含 FTP 独立账号） |
| --- | --- |
| ![连接与分享](screenshots/03-connect.png) | ![权限与安全](screenshots/04-access.png) |

| 挂载管理 | MCP 与远程 |
| --- | --- |
| ![挂载管理](screenshots/05-mounts.png) | ![MCP 与远程](screenshots/06-mcp.png) |

| 新建连接向导（一站式配置） | 在线静态版（GitHub Pages） |
| --- | --- |
| ![新建连接向导](screenshots/07-wizard.png) | https://bubu-lzy.github.io/CopyPartyPanel/ |

## 功能

- **流程化界面（v3）**：侧栏按流程分为「共享总览 → 服务列表 → 新建配置 → 全局设置」。**服务列表**动态列出当前每个连接（文件夹）的启停状态与共享方式，点击即可定位并高亮对应配置；**新建配置**下统一放置「新建连接」与「新建挂载」，一次填完文件夹、共享方式、权限、SMB 名与匿名开关，或协议、盘符、地址与账号密码，不用再先找目录再逐项拼凑。
- **MCP 与远程管理**：内置 MCP（Model Context Protocol）服务端，任何支持 MCP 的 Agent / 客户端都能查询状态、增删改连接、开关服务、调整全局设置、读取日志，以及创建 / 启停 / 删除盘符挂载。支持两条通道：
  - **Streamable HTTP**：`POST /mcp`（JSON-RPC 2.0），端口在 `39250–39260` 内自动选取，`Authorization: Bearer <令牌>` 或 `X-Panel-Token` 鉴权；`GET /mcp` 返回服务信息。
  - **stdio**：`CopyPartyPanel.exe --mcp`，通过 `runtime.json` 里的端口与令牌把 stdin/stdout 上的 JSON-RPC 转发给正在运行的面板，适合把命令直接填进客户端配置。
  - 默认 `enabled=true`、`allow_lan=true`、`allow_overlay=true`：面板启动时自动绑定 `127.0.0.1` 以及**全部局域网网卡与全部组网（Tailscale / ZeroTier / EasyTier 等）网卡地址**，并自动创建防火墙规则 `CopyParty Panel (MCP)`（TCP 端口）；界面可单独取消局域网 / 组网，保存后立即重启监听。
  - **一键复制 MCP JSON**：「MCP 与远程」页的「复制 MCP JSON」按钮会把可直接粘贴到客户端的 `mcpServers` 配置（优先取本机地址，并附带当前真实访问令牌）写入剪贴板，省去手动拼接 URL 与 `Authorization` 头；页面下方展示的是不含真实令牌的示例。
  - 工具共 21 个：`get_status`、`get_network`、`list_connections`、`get_connection_info`、`add_connection`、`update_connection`、`remove_connection`、`set_connection_enabled`、`set_service_enabled`、`update_settings`、`get_logs`、`set_autostart`、`repair_firewall`、`restart_mcp`、`quit_panel`、`list_mounts`、`create_mount`、`update_mount`、`remove_mount`、`set_mount_enabled`、`install_winfsp`。基本覆盖界面上所有可操作项（仅「打开共享页面 / 打开数据目录 / 选择文件夹对话框 / 复制到剪贴板 / 随机生成密码」等纯桌面交互未暴露给 Agent）。
- **一键挂载（rclone + WinFsp）**：内置 [rclone](https://rclone.org/) v1.76.1（`vendor/rclone/rclone.exe`，MIT License）与 [WinFsp](https://winfsp.dev/) 2.2 驱动安装包（`vendor/winfsp/winfsp-2.2.26323.msi`）。新建挂载选择协议（WebDAV / FTP / SFTP / SMB）、目标地址、账号密码与盘符，即可把远程目录挂成本地盘符（如 `Z:`），在资源管理器里像本地磁盘一样读写。
  - WebDAV / FTP / SFTP 走 `rclone mount` + WinFsp（首次使用需安装 WinFsp：安装程序可选组件默认勾选，面板「挂载管理」与 MCP `install_winfsp` 也能一键静默安装）。
  - SMB 走 Windows 原生 `net use`，无需 WinFsp 与 rclone。
  - 挂载列表保存在数据目录 `mounts.json`，支持逐项启停 / 编辑 / 删除；程序启动时自动重挂已启用项，退出时自动卸载全部盘符；盘符留空时自动挑选空闲盘符（D–Z），同一盘符不会被重复占用。
- **多文件夹与独立共享方式（v2）**：可添加最多 32 个共享文件夹，每个文件夹单独设置「启用 / 停用」、共享方式（网页/WebDAV/FTP 与/或 原生 SMB）、权限、SMB 共享名和匿名 SMB 开关；相同文件夹不能重复添加。典型用法：整个磁盘根目录 `D:\` 只走 WebDAV / 网页（只读），其下某个子目录只走 SMB（读写、允许匿名），互不影响。已保存配置下，每个文件夹的「启用」开关会立即生效；所有网页类文件夹停用后，面板自动切换为纯 SMB 模式，**不再启动 copyparty 进程**。
- **FTP 独立账号密码**：除默认网页共享账号（`share`）外，可在「权限与安全 → FTP 登录账号」或「新建连接」里直接填写 FTP 专用用户名与密码，无需再到 Windows 系统里建账户。面板以多账号方式传给 copyparty（`-a user:pass` + `--usernames` + 逐文件夹卷权限绑定 `-v src:mnt:spec,user`），集成测试已验证：正确账号可登录列目录，匿名 / 错误密码 / 错误用户名均被拒绝。
- **共享文件夹与协议**：指定共享目录，按需开启 HTTP / HTTPS / WebDAV / FTP / TFTP / **SMB**；前五种端口可自定义，SMB 固定使用 Windows 原生 445 端口。磁盘根目录（如 `D:\`）可直接作为共享目录，`D:` / `D:/` / `d:\` 会统一规范化为 `D:\`。多个网页类文件夹挂载到不同 URL 子目录（且自动避免同名目录冲突）。
- **局域网 / 组网 / 两者同时共享**：自动枚举网卡选择绑定地址（局域网直连或 Tailscale / ZeroTier / EasyTier 等虚拟网卡）。共享范围支持三种：
  - `lan`：仅局域网网卡（`-i <局域网IP>`）；
  - `overlay`：仅组网虚拟网卡（`-i <组网IP>`）；
  - `both`：同时监听局域网网卡与组网网卡（`-i <局域网IP>,<组网IP>`，FTP / TFTP 同样双地址监听），同一网络与异地组网的设备都能访问。
  启动前检测端口占用，就绪检测对每个绑定地址分别做 TCP 探测，启用 TFTP 时还会对每个地址做 UDP 探测。
  - **组网优先走 P2P 直连**：面板只负责绑定虚拟网卡地址，真正的链路（直连 / 中继）由组网工具决定——Tailscale、ZeroTier 等默认优先打洞建立 P2P 直连，只有打洞失败才回落到中继服务器；面板与界面指引已注明如何确认客户端显示的是 Direct / 直连。
- **原生 SMB 共享（Windows）**：开启 `protocols.smb` 且某文件夹勾选「SMB 网络共享」后，由面板批量差分创建对应的 Windows SMB 共享（iPad「连接服务器」填 `smb://<IP>/<共享名>`），并自动放行防火墙 TCP 445（所有配置文件，组网虚拟网卡同样生效）。共享名留空时自动生成：磁盘根目录为 `CopyParty-D`，其他为 `CopyParty-<目录名>`（重名自动追加 `-2` / `-3`），也可手动指定；描述以 `CopyParty` 开头用于识别归属，若系统中已存在同名但非本面板创建的共享，面板会拒绝覆盖并提示。权限按文件夹 `permissions` 是否含 `w` / `m` / `d` 推导为只读（`ReadAccess`）或读写（`ChangeAccess`），停止共享 / 退出 / 卸载时自动移除全部自建共享。
  - **允许匿名 SMB（按文件夹单独开关）**：`shares[].smb_anonymous`。首次为任一目录开启时把系统的原始取值写入 `smb_anonymous.json`，一键完成 Guest 启用并去除密码要求、`RestrictNullSessAccess=0`、`EveryoneIncludesAnonymous=1`、`LimitBlankPasswordUse=0`、`NullSessionShares` 追加所有匿名共享名、从 `SeDenyNetworkLogonRight` 移除以 `-501` 结尾的 Guest SID、客户端 `AllowInsecureGuestAuth=1`、`icacls` 为各匿名共享目录授予 NTFS 权限。关闭 / 停止 / 卸载 / 配置失败时按原始值全量回滚并移除 Guest 的 NTFS 权限与共享名（`LanmanServer` 参数变化时自动重启该服务）。
  - SMB 登录使用 **本机 Windows 账户与密码**（或微软账户邮箱与密码），不使用面板的「访问密码」；匿名开启后同一网络内的设备可免密码访问。
- **快速连接**：为每个可用端点生成二维码，支持一键复制链接；密码保护时自动拼接访问凭据。同时开启局域网 + 组网时，端点按网卡分别列出（`http@lan` / `http@overlay` 等），二维码与分享信息按「局域网」「组网」分别标注地址。SMB 端点不生成二维码（Windows / iPad 均不支持 `smb://` 二维码拉起），提供一键复制 UNC 路径 / `smb://` 地址，并在「访问权限」页与分享信息中单独列出。
- **权限快速设置**：在「权限与安全」先选择要设置的文件夹，再用预设快速定权限，并可逐项微调读取 / 写入 / 移动 / 删除 / 点文件 / 管理；访问密码对所有网页类文件夹统一生效；SMB 按文件夹映射为只读或读写。
- **默认管理员启动**：Windows 上面板默认通过 `ShellExecuteW("runas")` 自提权（UAC），以便一键配置原生 SMB、Anonymous 策略与防火墙；加 `--no-elevate` 可跳过提权（此时 SMB 相关配置会提示需要管理员权限）。
- **托盘常驻**：打开管理面板、打开共享页面、复制链接、启动/停止、开机自启、打开共享文件夹、打开数据目录、退出。
- **面板窗口随程序退出**：管理面板是一个**内嵌 WebView2 窗口**（`app/ui_window.py`，基于 pywebview + 系统自带 WebView2 运行时，类似 Electron 的轻量方案），由面板主进程拉起自己的 `--ui-window` 子进程显示，没有地址栏 / 标签页等浏览器外壳，也不依赖、不占用系统的 Edge / Chrome；窗口使用独立的临时 WebView2 数据目录（`%LOCALAPPDATA%\CopyPartyPanel\ui\wv-*`），关闭窗口只结束这个子进程（托盘继续运行），托盘退出、面板内退出、MCP `quit_panel` 或 `--shutdown` 时窗口随程序一起关闭并清理临时目录（子进程同时挂在 Job Object 上，即使面板崩溃也会一起退出）。仅当系统缺少 WebView2 运行时时才回退到 Edge/Chrome `--app` 窗口（独立临时配置 `run-*`）或默认浏览器；若面板已退出而页面仍残留，页面会显示「CopyParty 面板已退出」浮层，面板重新启动后点「重新加载页面」即可恢复。
- **系统集成**：单实例（互斥量）、Job Object 保证退出时回收 copyparty 子进程、防火墙规则自动修复（`CopyParty Panel (copyparty.exe)` 与 `CopyParty Panel (SMB 445)`）、开机自启。

## 目录结构

```
app/                 Python 后端（仅标准库 + cryptography + pystray/Pillow(托盘)）
  main.py            入口：托盘、单实例、命令行 --autostart/--no-open/--shutdown/--wait/--version/--no-elevate/--cleanup/--mcp/--ui-window
  backend.py         状态机：生成 copyparty 命令行、SMB 共享与匿名访问编排、启动/停止/就绪检测/日志
  api.py             管理面板 HTTP 服务（ThreadingHTTPServer，仅 127.0.0.1，X-Panel-Token 鉴权）
  mcp.py             MCP 服务端：Streamable HTTP + stdio 双通道、21 个工具、远程客户端转发
  mount.py           盘符挂载：rclone mount（WebDAV/FTP/SFTP）+ WinFsp 检测/安装 + SMB net use
  network.py         网卡枚举与局域网/组网分组、端口占用检测
  certs.py           自签 TLS 证书生成
  winutil.py         剪贴板、防火墙(netsh)、原生 SMB / 匿名访问(PowerShell)、开机自启(计划任务)、管理员提权、单实例、面板窗口（内嵌 WebView2 子进程 / 回退浏览器）等 Windows 封装
  ui_window.py       内嵌管理面板窗口（pywebview + WebView2，独立子进程，随主程序退出）
  smb_script.py      多 SMB 共享批量差分配置与匿名系统策略的 PowerShell 脚本源
  utils.py           路径/日志/配置读写等工具
web/                 桌面版前端面板（原生 HTML/CSS/JS，无框架、无构建步骤）
  index.html app.css app.js  vendor/qrcode.js
docs/                GitHub Pages 在线静态版（同一套界面，纯内存演示：不读写磁盘、不发起网络请求）
assets/              图标与 logo（app.ico / app.png / logo.svg / tray_*.png）
packaging/           PyInstaller 入口、版本信息、spec 文件
installer/           Inno Setup 脚本 CopyPartyPanel.iss 与向导位图
scripts/             开发服务器、图标生成、安装向导素材生成脚本
screenshots/         README 宣传截图（在线静态版界面）
vendor/copyparty.exe 上游冻结版可执行文件（Nuitka bundle）
vendor/copyparty-src/copyparty-1.20.29/LICENSE  上游许可证（MIT）
vendor/rclone/rclone.exe                       内置挂载内核 rclone v1.76.1（MIT）
vendor/winfsp/winfsp-2.2.26323.msi             WinFsp 2.2 驱动安装包（GPLv3，含 FLOSS 例外）
```

## 运行环境（构建机）

- Windows 10/11 x64
- Python 3.11 64 位：`pip install pyinstaller pystray pillow cryptography pywebview`（pywebview 会自动带上 pythonnet / clr_loader，用于 WebView2 内嵌窗口）
- Inno Setup 7（默认路径 `C:\Program Files\Inno Setup 7\ISCC.exe`，需带 `Languages\ChineseSimplified.isl`）

## 开发调试

```bash
# 只启动管理面板与后端（不建托盘），数据目录单独指定避免污染 %APPDATA%\CopyPartyPanel
py -3.11 scripts/dev_server.py --start --port 39230 --data _lab/devdata
# 启动后终端会打印 http://127.0.0.1:39230/?token=... 与 X-Panel-Token
```

## 重新打包

```bat
set R=C:\path\to\project

REM 1) 生成图标与安装向导素材（可选，assets/ 与 installer/*.bmp 已随仓库提供）
py -3.11 scripts\make_assets.py
py -3.11 scripts\make_installer_art.py

REM 2) PyInstaller 打包（spec 已含 web/ assets/ 与 app.mcp / app.mount 隐式导入）
py -3.11 -m PyInstaller --noconfirm --clean "%R%\packaging\CopyPartyPanel.spec"

REM 2.1) 复制内置运行时组件到产物目录（与 exe 同级）
copy /Y "%R%\vendor\copyparty.exe" "%R%\dist\CopyPartyPanel\"
xcopy /E /I /Y "%R%\vendor\rclone" "%R%\dist\CopyPartyPanel\vendor\rclone"
xcopy /E /I /Y "%R%\vendor\winfsp" "%R%\dist\CopyPartyPanel\vendor\winfsp"

REM 3) Inno Setup 编译安装程序 → dist\CopyPartyPanel-Setup-1.0.0.exe
"C:\Program Files\Inno Setup 7\ISCC.exe" "%R%\installer\CopyPartyPanel.iss"
```

> 源码 zip 由 `dist\CopyPartyPanel\` 之外的项目源码打包（`CopyPartyPanel-1.0.0-src/` 顶层目录），不含 `dist/`、`build/`、`_lab2/` 等中间产物；`vendor/rclone/rclone.exe` 体积较大（约 80 MB），可按需下载 rclone v1.76.1 windows-amd64 后放入 `vendor/rclone/`。

> Git Bash 下调用安装程序时需加 `MSYS2_ARG_CONV_EXCL="*" MSYS_NO_PATHCONV=1`，否则 `/VERYSILENT` 等参数会被路径转换导致进入交互向导。

## 安装程序行为

- 默认安装到 `C:\Program Files\CopyPartyPanel`，需要管理员权限（写入防火墙规则）。
- 可选任务：登录后自启（默认勾选）；**安装 WinFsp 磁盘挂载驱动**（默认勾选，仅在系统未安装 WinFsp 时静默执行内置 MSI，失败不影响安装，之后可在面板或 MCP 中重试）。自启使用计划任务 `CopyPartyPanel`（`schtasks /SC ONLOGON /RL HIGHEST`，路径 `%SystemRoot%\System32\Tasks\CopyPartyPanel`），以最高权限登录自启、**不再弹出 UAC**；若创建计划任务失败会回退写入 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\CopyPartyPanel`（此方式启动时会提示 UAC）。桌面快捷方式默认不勾选。
- 安装完成后自动放行两条入站规则（均 `profile=any`，先删后加）：`CopyParty Panel (copyparty.exe)` 与 `CopyParty Panel (SMB 445)`（TCP 445）。MCP 端口的防火墙规则 `CopyParty Panel (MCP)` 由面板启动 MCP 时按实际端口自动创建 / 更新。
- 安装向导最后一页勾选「立即运行」时，启动的面板进程继承安装程序的管理员权限（不再经过 `runasoriginaluser`），因此首次启动即可直接配置 SMB 与防火墙。
- 升级安装前会先执行 `--shutdown --wait`，必要时 `taskkill` 旧进程；`[Registry]` 不再写入 Run 自启项，统一由安装代码按任务选择写入计划任务或回退 Run 值。
- 管理面板窗口使用系统自带的 WebView2 运行时（Windows 11 与装有新版 Edge 的 Windows 10 默认已具备），无需额外安装；缺失时自动回退到 Edge/Chrome `--app` 窗口。
- 卸载时停止程序并执行 `--cleanup`（移除全部 `CopyParty*` 自建 SMB 共享、按 `smb_anonymous.json` 回滚匿名访问策略），删除两条防火墙规则、计划任务与 HKCU Run 值；交互卸载可选择是否同时删除 `%APPDATA%\CopyPartyPanel`（配置、日志、证书），静默卸载保留用户数据。

## SMB 共享（Windows 原生）说明

- 共享名规则：留空自动生成，磁盘根目录为 `CopyParty-D`、其他为 `CopyParty-<目录名>`（清洗非法字符，重名追加 `-2` / `-3`）；也可手动指定（最长 80 字符，不能包含 `\ / : * ? " < > |`，不能重名）。v1 旧配置自动迁移为单个文件夹， SMB 共享名保持 `CopyParty`。描述以 `CopyParty` 开头用于识别归属；若系统中已存在同名但非本面板创建的共享，面板会拒绝覆盖并提示先重命名 / 删除。共享路径按 Windows 规范解析，磁盘根目录保留 `D:\`（不会退化为驱动器相对路径 `D:`）。
- 只读 / 读写由各文件夹 `permissions` 是否含 `w` / `m` / `d` 推导：只读用 `New-SmbShare -ReadAccess`（映射 NT `Everyone` / 本机本地化名称），读写用 `-ChangeAccess`；多条共享逐项配置，单项失败不中断其余共享，并在错误信息中汇总。
- **可通过组网访问**：SMB 由 Windows `LanmanServer` 在所有接口上监听 TCP 445，面板创建的防火墙规则对所有配置文件生效；`overlay` / `both` 模式下在连接页会分别给出 `smb://<局域网IP>/<共享名>`、`smb://<组网IP>/<共享名>`，iPad / 手机接入同一组网后用组网地址即可。实际走直连还是中继由组网工具决定（默认优先 P2P 直连）。
- **允许匿名 SMB（按文件夹单独开关）**：`shares[].smb_anonymous`，仅 `protocols.smb` 与该文件夹 `smb=true` 时生效；开启后配置 Guest 账户、注册表项、`NullSessionShares`、`SeDenyNetworkLogonRight`、客户端 `AllowInsecureGuestAuth` 与共享目录 NTFS ACL；原始系统值保存在数据目录 `smb_anonymous.json`（新格式 `acl: [{folder, perm: 'RX'|'M'}]`、`null_shares: [...]`、`orig: {...}`，兼容读取旧格式 `acl_folders`）。关闭该文件夹的匿名、停止共享、退出程序或卸载时，按原始值恢复注册表 / 账户 / 安全策略并删除 Guest 的 NTFS 权限（策略写入依赖 `secedit`，恢复需要数秒；`LanmanServer` 参数变更会自动重启该服务）。
- SMB 不使用面板的「访问密码」：匿名关闭时需用 Windows 本机账户 / 微软账户登录；匿名开启后为免密码访问。SMB 共享仅随服务运行状态存在，面板停止共享或退出时自动移除。
- iPad / iPhone 在「文件 → 连接服务器」输入 `smb://<IP>/<共享名>`；Windows 资源管理器地址栏输入 `\\<IP>\<共享名>`。

## 数据位置

- 用户数据：`%APPDATA%\CopyPartyPanel`（`config.json`、`mounts.json`、`logs/`、`certs/`、`hist/`、`runtime.json`、`smb_anonymous.json`），可用环境变量 `CPP_PANEL_DATA` 覆盖。其中 `mounts.json` 保存盘符挂载列表（仅存于当前用户数据目录，密码字段供本机挂载使用；界面与 MCP 返回时只给出 `has_password`，不回显明文，传给 rclone 前用 `rclone obscure` 混淆），`smb_anonymous.json` 仅在开启过匿名 SMB 且尚未回滚时存在，记录 `acl`（各匿名目录及权限）、`null_shares` 与系统策略原值 `orig`（`restrict` / `eia` / `lbpu` / `guest` / `insecure_guest` / `deny_network`），供关闭匿名、停止共享、退出、卸载或配置失败时回滚。
- 默认共享目录：`C:\Users\<用户名>\CopyPartyShare`（首次运行自动创建）；支持直接填写磁盘根目录如 `D:\`。
- 管理面板端口：`127.0.0.1:39230–39240` 内自动选空闲端口。
- 面板窗口临时数据：`%LOCALAPPDATA%\CopyPartyPanel\ui\wv-*`（内嵌 WebView2 窗口，退出时自动清理；回退浏览器窗口时为 `run-*`；异常残留会在下次打开面板时清扫）。

## 配置字段（`config.json`，v2）

| 字段 | 说明 |
| --- | --- |
| `version` | 配置版本，当前 `2`；v1 旧配置首次加载时自动迁移并回写 |
| `shares` | 共享文件夹列表（最多 32 项），每项：`id`（稳定标识）、`folder`（路径，支持根目录）、`enabled`（单独启停）、`web`（走网页/WebDAV/FTP）、`smb`（走 Windows 原生 SMB）、`permissions`（权限字母串，如 `rw`、`rwmd`）、`smb_name`（SMB 共享名，留空自动生成）、`smb_anonymous`（该文件夹是否允许匿名 SMB） |
| `mode` | 共享范围：`lan` 局域网共享 / `overlay` 组网共享 / `both` 局域网 + 组网（同时开启） |
| `bind_ip` | 主网卡 IP；留空表示自动选择推荐网卡。`lan` 与 `both` 下指局域网网卡，`overlay` 下指组网网卡 |
| `bind_ip_overlay` | 仅 `both` 有效：组网网卡 IP，留空自动推荐；其他模式下会被清空 |
| `protocols` | 全局各协议开关：`http` / `https` / `webdav` / `ftp` / `tftp` / `smb`（至少开启一种；`smb` 为所有 SMB 文件夹的总开关） |
| `ports` | 端口：`web`（HTTP/HTTPS/WebDAV 共用）/ `ftp` / `tftp`；SMB 固定 445，不在配置中保存，与其他协议端口冲突时保存会被拒绝 |
| `password` | 访问密码，对网页类文件夹生效，留空表示无密码 |
| `ftp_user` / `ftp_password` | 独立的 FTP 登录账号与密码；`ftp_user` 留空表示沿用默认账号 `share`。两者成对生效，密码至少 6 位，不能含换行或控制字符 |
| `mcp` | MCP 服务端配置：`enabled`（总开关，默认 `true`）、`allow_lan`（允许局域网访问，默认 `true`）、`allow_overlay`（允许组网访问，默认 `true`）；三者默认全部开启，启动时绑定本机 + 全部局域网网卡 + 全部组网网卡 |
| `share_enabled` | 是否开启共享（总开关） |

## MCP 接入说明

- 服务地址：`http://<本机或网卡IP>:<39250–39260>/mcp`，实际端口与监听地址见面板「MCP 与远程」页；鉴权用 `Authorization: Bearer <令牌>`（令牌即面板 `runtime.json` 的 `token`，界面可一键复制）。最省事的接入方式是直接点「MCP 与远程」页的 **复制 MCP JSON**，把下面这份结构（含真实令牌）粘进客户端配置即可；在线静态版同样提供该按钮，只是其中为演示令牌。
- 传输方式：Streamable HTTP（`POST /mcp`，JSON-RPC 2.0，支持批量请求；`initialize`、`ping`、`tools/list`、`tools/call`、`prompts/list`、`resources/list`；通知返回 `202`，`tools/call` 返回 `content` 文本块与 `structuredContent`）。
- 客户端配置示例（HTTP）：

```json
{
  "mcpServers": {
    "copyparty": {
      "url": "http://127.0.0.1:39250/mcp",
      "headers": { "Authorization": "Bearer <面板「MCP 与远程」页复制的令牌>" }
    }
  }
}
```

- 客户端配置示例（stdio，经本机正在运行的面板转发）：

```json
{
  "mcpServers": {
    "copyparty": {
      "command": "C:\\Program Files\\CopyPartyPanel\\CopyPartyPanel.exe",
      "args": ["--mcp"]
    }
  }
}
```

- 工具一览：
  - 查询：`get_status`（共享状态、端点、挂载与 MCP 自身信息、开机自启、数据目录）、`get_network`（网卡枚举与组网检测，`refresh=true` 强制重新扫描）、`list_connections`、`get_connection_info`、`get_logs`；
  - 连接：`add_connection`、`update_connection`、`remove_connection`、`set_connection_enabled`；权限既可用 `permissions`（`r` 浏览下载 / `w` 上传 / `m` 移动 / `d` 删除 / `a` 管理面板 / `.` 查看隐藏文件），也可用 `preset`（`read` / `upload` / `readwrite` / `modify` / `full`，与界面 5 个权限预设一一对应）；
  - 全局：`set_service_enabled`（启停共享总开关）、`update_settings`（协议、端口、模式、网卡、密码、FTP 账号、MCP 访问范围等）、`set_autostart`（开机自启）、`repair_firewall`（重建 copyparty / SMB 防火墙规则）、`restart_mcp`（重新检测网卡并重启 MCP）、`quit_panel`（退出面板进程，会停止共享并卸载挂载）；
  - 挂载：`list_mounts`、`create_mount`、`update_mount`、`remove_mount`、`set_mount_enabled`、`install_winfsp`。
- 默认访问范围：`enabled=true`、`allow_lan=true`、`allow_overlay=true`。即只要本机存在局域网 / 组网网卡，MCP 就同时监听这些网卡地址（实测同时绑定 `127.0.0.1`、局域网 IP 与 Tailscale / EasyTier 等组网 IP），并自动创建入站防火墙规则 `CopyParty Panel (MCP)`；可在界面取消勾选或通过 `update_settings` 收紧，保存后 MCP 自动按新范围重启。

## 盘符挂载说明

- 支持协议：`webdav`、`ftp`、`sftp`（`rclone mount` + WinFsp）与 `smb`（Windows 原生 `net use`，无需驱动）。
- 新建挂载参数：`type`、`target`（如 `http://192.168.1.24:3923/` 或 `host:port`）、`user`、`password`、`drive`（`A`–`Z` 单字母，留空自动选择空闲盘符）、`name`（卷标）、`enabled`。最多 16 条。
- 环境检测：面板「挂载管理」页会显示 rclone 内核与 WinFsp 驱动状态；WinFsp 未安装时可点击「安装 WinFsp」，优先使用内置 MSI 静默安装（`msiexec /i ... /qn /norestart`），内置文件缺失时才回退从 GitHub 下载。
- 生命周期：`mounts.json` 持久化；程序启动时在后台自动重挂所有 `enabled=true` 的挂载，退出时 `unmount_all()` 卸载全部盘符；rclone 进程随面板退出被回收（Job Object）。
- 注意：WebDAV / FTP / SFTP 挂载依赖 WinFsp 驱动；SMB 挂载使用当前 Windows 登录身份或填写的账号密码，以 `net use <盘符>: \\host\share /persistent:no` 建立本次会话连接（不写入注册表持久映射，退出时由面板主动断开）。

## 协议与致谢

- 上游 copyparty：https://github.com/9001/copyparty （MIT License，Copyright (c) 2019 ed）
- 挂载内核 rclone v1.76.1：https://github.com/rclone/rclone （MIT License）
- 磁盘挂载驱动 WinFsp 2.2：https://github.com/winfsp/winfsp （GPLv3，含 FLOSS 例外；安装包 `vendor/winfsp/winfsp-2.2.26323.msi` 原样随附，未做修改）
- 二维码生成：`web/vendor/qrcode.js`（qrcode-generator by Kazuhiko Arase，MIT License）
