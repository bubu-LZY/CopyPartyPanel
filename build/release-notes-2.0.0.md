## CopyParty 面板 2.0.0

Electron 重构版：程序自带窗口，文件服务全部在进程内实现，不再依赖浏览器、Python 或 copyparty.exe。

### 主要变化

- **独立窗口**：Electron `BrowserWindow` 加载本地界面，不再调用 Edge/Chrome `--app`，没有浏览器同步弹窗。
- **启动快**：全部协议在进程内启动，实测约 120 ms（1.x 为 15–22 秒，且经常 22 秒超时失败）。
- **网卡自己选**：`os.networkInterfaces()` 列出网卡名 / IP / 前缀 / MAC，勾选即绑定，不勾选 = 全部网卡；不再用 PowerShell 查网卡，也不做「局域网 / 组网」自动猜测。
- **协议更全**：HTTP 网页浏览、WebDAV（RFC 4918，含 LOCK/UNLOCK、PROPPATCH、DASL SEARCH）、FTP（自实现，PASV/EPSV、MLSD、REST 续传）、SFTP（ssh2，RSA+Ed25519 主机密钥）、SMB（Windows 原生 `net share`）。
- **单页配置**：新建 / 克隆 / 编辑连接都在同一屏完成（名称、文件夹、权限、协议、网卡、端口、账号、连接地址、开机与挂载、日志），不用来回切目录。
- **开机静默启动**：每个连接可勾选「开机自动运行」；程序登录自启后只拉起勾选了的连接与挂载，窗口不弹出，托盘可随时打开。
- **MCP 服务**：进程内 Streamable HTTP `/mcp`，17 个工具（状态、网卡、连接增删改、启停、全局设置、日志、开机自启、挂载），Bearer 令牌鉴权，界面可一键复制 MCP 配置 JSON。
- **盘符挂载**：SMB 走 `net use`，WebDAV / FTP / SFTP 走内置 rclone v1.76.1 + WinFsp（安装包内含 WinFsp MSI，缺失时界面可一键安装）。
- **自动迁移 1.x 配置**：首次启动读取 `%APPDATA%\CopyPartyPanel\config.json`，保留共享目录、权限、端口和已选网卡。

### 安装

- 运行 `CopyPartyPanel-Setup-2.0.0.exe`（就地覆盖 1.x 安装，清理旧版 copyparty 文件、旧防火墙规则与旧计划任务）。
- 源码包：`CopyPartyPanel-2.0.0-src.zip`（不含 node_modules 与 rclone/WinFsp 二进制，说明见 README）。

### 安全与稳定性审查修复

- 修复认证 fail-open：匿名关闭且无账号时 HTTP / WebDAV / FTP / SFTP 一律拒绝，空密码账号不再被接受，比较改为恒定时间。
- 修复 NTFS junction / 符号链接越权：所有协议在读写删前做 realpath 校验，无法逃出共享根目录。
- 修复 1.x 迁移错读 `s.perms`（旧字段为 `permissions`）：不再把只读共享升级为可写；迁移后默认关闭匿名并生成随机密码账号。
- 新安装默认关闭匿名、共享只读、不启用 SMB；防火墙规则仅对专用网络生效；SMB 匿名只允许读取。
- 协议开关独立生效；只读连接不能写入或删除；HTTP/WebDAV/FTP/SFTP 支持密码掩码显示与原子配置保存（保留 `.bak`）。
- 加固 Electron：sandbox、CSP、导航与 IPC 来源校验、URL 协议白名单；退出时完整清理服务与挂载。
- rclone 挂载改用临时配置文件传参，避免连接串注入与密码出现在命令行；SMB `net use` 参数校验。
- 修复 MCP 请求体未鉴权先读取、大包耗尽内存、工具保存后状态未重启生效等问题；配置文件损坏时从备份恢复并 fail-closed。
- 修复启停并发、FTP PASV 超时与指令行长度限制、SFTP 句柄与 SETSTAT 权限、WebDAV COPY/MOVE 自覆盖丢数据、日志无限增长等问题。

### 已知限制

- 不含自签 HTTPS（局域网 / 组网内直接用 HTTP）。
- 匿名 SMB 策略（1.x 的注册表 + secedit 逻辑）未迁移。
