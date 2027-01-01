# CopyParty 面板 2.0（Electron 版）

一个独立的 Windows 桌面文件共享管理工具：界面自带（Electron 窗口，不依赖任何浏览器），
文件服务全部在进程内实现（HTTP / WebDAV / FTP / SFTP / SMB），不调用 PowerShell，不依赖外部二进制。

## 与 1.x（Python + copyparty）的差别

| 项目 | 1.x | 2.0 |
| --- | --- | --- |
| 界面 | 本地 HTTP 服务 + Edge `--app` 打开（会带出 Edge 同步弹窗） | Electron `BrowserWindow` 加载本地页面，完全独立 |
| 启动耗时 | 15–22 秒（PyInstaller 解包 + copyparty.exe 启动 + 22 秒就绪超时） | 约 120 ms 起全部协议（实测） |
| 网卡 | 每次 `powershell.exe Get-NetAdapter`（2.8 秒起，偶发 12 秒超时），按关键词猜「局域网 / 组网」，EasyTier 的 `et_3_smtl` 会被误判 | `os.networkInterfaces()`（约 8 ms），列出网卡名 / IP / 前缀 / MAC，由用户勾选，不做分类猜测 |
| 协议 | copyparty（HTTP/WebDAV/FTP/TFTP + 原生 SMB） | 自实现 HTTP/WebDAV（RFC 4918 + LOCK + DASL SEARCH）、自实现 FTP、ssh2 SFTP、Windows `net share` SMB |
| 设置 | 「协议与端口 / 权限与安全 / 挂载管理 / MCP」分目录，配一个连接要来回切页 | 单页：连接配置、网卡与端口、访问账号、连接地址、开机与挂载、运行日志都在同一屏；新建 / 克隆 / 编辑共用一张表单 |
| 开机自启 | 计划任务拉起托盘 | 安装时写入 HKCU Run（`--autostart`），静默启动到托盘；每个连接可单独勾选「开机自动运行」，启动时只拉起勾选了的连接与挂载 |
| MCP | Streamable HTTP `/mcp`，16 个工具 | 进程内 MCP 服务，与 HTTP 同端口 `/mcp`，17 个工具（状态、网卡、连接增删改、启停、全局设置、日志、开机自启、挂载管理），Bearer 令牌鉴权，界面一键复制 MCP 配置 JSON |
| 盘符挂载 | rclone + WinFsp（WebDAV/FTP/SFTP）、`net use`（SMB） | 同样支持：SMB 用 `net use`，WebDAV / FTP / SFTP 用内置 rclone v1.76.1 + WinFsp（安装包内置 WinFsp MSI，未装时界面可一键安装） |

## 运行

```bash
npm install
npm start          # 等同于 npx electron .
```

数据目录默认 `%APPDATA%\CopyPartyNext`（`config.json`、`panel.log`、`sftp_rsa_key`、`sftp_host_key`），
可用环境变量 `CPP_DATA` 覆盖（注意传原生路径，如 `C:/Temp/cppdata`）。

## 打包（生成安装程序与可移植目录）

```bash
npm install                                   # 需要 electron（devDependency）
node build/package.js                         # → dist\CopyPartyPanel-win32-x64（可移植目录）
"C:\Program Files\Inno Setup 7\ISCC.exe" installer\CopyPartyPanel.iss
                                              # → dist\CopyPartyPanel-Setup-2.0.0.exe
```

- `build/package.js` 用已安装的 `node_modules\electron\dist` 组装应用目录（不联网下载 Electron），
  在 `build\app` 里安装生产依赖，再用 `rcedit` 写入图标与版本号。
- 若 `node_modules\electron\dist` 缺失，先执行
  `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node node_modules/electron/install.js`。
- Git Bash 下调用 ISCC 需要 `MSYS2_ARG_CONV_EXCL="*" MSYS_NO_PATHCONV=1`。
- 源码包不含大体积二进制：请自行下载 [rclone v1.76.1 windows-amd64](https://github.com/rclone/rclone/releases/download/v1.76.1/rclone-v1.76.1-windows-amd64.zip)，把 `rclone.exe` 放到 `vendor/rclone/`；[WinFsp 2.2](https://winfsp.dev/rel/) 的 MSI 放到 `vendor/winfsp/winfsp-2.2.26215.msi`（不打包挂载组件时程序其余功能不受影响，只是 WebDAV/FTP/SFTP 挂载不可用）。

## 协议实现说明

### HTTP / WebDAV（`src/server/httpdav.js`）
- `OPTIONS` 返回 `DAV: 1, 2, 3`、`MS-Author-Via: DAV`、完整 `Allow`（Windows 资源管理器 / Finder / RaiDrive / 手机客户端挂载需要的头）。
- `PROPFIND`（Depth 0/1/infinity）、`GET/HEAD`（支持 Range）、`PUT`、`DELETE`、`MKCOL`、`COPY`、`MOVE`、`PROPPATCH`、`LOCK/UNLOCK`（含 `Lock-Token` 与 `If` 刷新）、`SEARCH`（DASL `basicsearch`）。
- 属性：`displayname`、`resourcetype`、`getcontentlength`、`getcontenttype`、`getlastmodified`、`creationdate`、`getetag`、`supportedlock`、`lockdiscovery`、`quota-available-bytes`、`quota-used-bytes`。
- 目录 URL 自动补尾斜杠，中文 / 空格文件名正确 percent-encode，`..` 越权拒绝；权限按连接（r/w/m/d）校验。

> WebDAV 标准本身没有搜索能力，`SEARCH`（DASL，RFC 5323）是可选扩展，多数客户端（资源管理器、Finder、播放器）不实现它，只做本地过滤。
> 本实现仍按 RFC 5323 提供 `basicsearch`，支持 `D:contains` 的客户端可以直接搜。

### FTP（`src/server/ftpd.js`）
自实现：`USER/PASS`、`PASV/EPSV`、`LIST/NLST/MLSD`、`RETR/STOR/APPE`、`SIZE/MDTM`、`DELE/MKD/RMD/RNFR/RNTO`、`REST`、`FEAT/OPTS UTF8`。
虚拟根 `/` 列出所有连接，`/<连接名>/...` 进入对应目录，权限逐连接校验。

### SFTP（`src/server/sftpd.js`）
`ssh2` Server 端 SFTP 子系统：`OPEN/READ/WRITE/CLOSE`、`OPENDIR/READDIR`、`STAT/LSTAT/FSTAT`、`MKDIR/RMDIR/REMOVE/RENAME`、`REALPATH/SETSTAT`。
主机密钥同时提供 RSA-2048 与 Ed25519，KEX / Cipher / MAC 列表放宽以兼容老客户端。

### SMB（`src/manager.js` `syncSmb`）
Windows 原生 `net share <名>=<目录> /grant:everyone,read|change /remark:CopyParty`，停止时 `net share <名> /delete /y`。需要管理员权限，失败会在界面提示。

## MCP 用法

界面「MCP 与远程」卡片里可开关 MCP、查看令牌、一键复制配置 JSON。客户端（Claude Desktop / Cursor / 其他 MCP 客户端）配置示例：

```json
{
  "mcpServers": {
    "copyparty-panel": {
      "type": "http",
      "url": "http://<面板IP>:3923/mcp",
      "headers": { "Authorization": "Bearer <界面里的令牌>" }
    }
  }
}
```

工具：`get_status` `get_network` `list_connections` `get_connection_info` `add_connection` `update_connection` `remove_connection` `set_connection_enabled` `set_service_enabled` `update_settings` `get_logs` `set_autostart` `list_mounts` `create_mount` `update_mount` `remove_mount` `set_mount_enabled`。

## 目录结构

```
src/
  main.js              Electron 主进程：窗口、IPC、单实例、退出时停止服务
  preload.js           contextBridge 接口
  manager.js           配置读写、网卡枚举、Basic 鉴权、各协议启停、SMB 同步
  server/httpdav.js    HTTP + WebDAV 处理
  server/webdav-core.js XML、路径解析、锁表、HTML 目录页
  server/ftpd.js       FTP 服务
  server/sftpd.js      SFTP 服务（ssh2）
  mounts.js            盘符挂载（rclone mount / net use / WinFsp 检测）
  mcp.js               内置 MCP 服务（Streamable HTTP / JSON-RPC 2.0，17 个工具）
  renderer/            单页界面（原生 HTML/CSS/JS，无框架）
  assets/              图标
vendor/rclone/rclone.exe     内置挂载内核（v1.76.1，MIT）
vendor/winfsp/*.msi          WinFsp 驱动安装包（GPLv3，含 FLOSS 例外）
build/package.js       组装 dist\CopyPartyPanel-win32-x64
installer/             Inno Setup 脚本与向导图片
test/                  无界面协议自测脚本（harness / sftp / timing）
```

## 已实测

- WebDAV：curl 走 OPTIONS / PROPFIND Depth:1 / PUT / GET / Range / MKCOL / MOVE / COPY / DELETE / LOCK / SEARCH 全部通过；无凭据 401，只读连接 PUT 403。
- FTP：列根目录、列子目录、下载、上传、错误密码 530 全部通过。
- SFTP：ssh2 客户端 readdir / read / mkdir / write / rename / unlink / rmdir 全部通过；Windows 自带 `ssh.exe` 可完成密钥交换进入认证。
- 稳定性：HTTP / FTP 大文件传输被强制中断（`curl --max-time 0.05`）不会导致进程退出。
- 启动耗时 120 ms（含 60 ms 等待），停止 7 ms。

## 安全默认

- 新安装默认关闭匿名访问，并生成一个随机密码账号；共享默认只读、不启用 SMB。
- 无账号且匿名关闭时，HTTP / WebDAV / FTP / SFTP 一律拒绝访问。
- 所有协议对共享根目录做 realpath 校验，NTFS junction / 符号链接无法越出共享目录。
- 每个共享的 HTTP / WebDAV / FTP / SFTP / SMB 协议开关独立生效。
- 界面与 MCP 状态输出中的密码统一打码；配置先写临时文件再原子替换并保留 `.bak`。
- 安装器防火墙规则仅对专用网络生效；SMB 共享默认只授予 everyone 只读，写入需配置 Windows 账号。
- 从 1.x 迁移时会读取旧 `permissions` 字段，不会把只读共享升级为可写，并关闭匿名访问。

## 已知限制

- SMB 需要管理员权限；匿名 SMB 策略（1.x 那套注册表 + secedit）未迁移。
- 暂无自签 HTTPS（局域网/组网内直接用 HTTP；要给外网用请配正规证书）。
- 挂载的「开机挂载」跟随程序启动（程序自启 → 自动挂载勾选项）；SMB 挂载需要本机凭据，WebDAV/FTP/SFTP 需要 WinFsp。
- Windows 上 curl 自带的 libssh2（WinCNG 后端）与本机 SFTP 握手失败（最小算法组合也失败），属该 curl 构建限制；OpenSSH 与 ssh2 客户端正常。

## 许可

MIT License。界面图标沿用 CopyParty 面板 1.x 的素材。
