# 构建产物说明

安装程序体积较大（约 50 MB，内含 PyInstaller 打包的 `copyparty.exe`、`rclone.exe` 与 WinFsp 驱动 MSI），
不再直接提交到 Git 仓库，统一通过 GitHub Releases 分发：

- `CopyPartyPanel-Setup-1.0.0.exe` — Windows 安装程序：<https://github.com/bubu-LZY/CopyPartyPanel/releases/download/v1.0.0/CopyPartyPanel-Setup-1.0.0.exe>
- `CopyPartyPanel-1.0.0-src.zip` — 完整源代码与构建素材：<https://github.com/bubu-LZY/CopyPartyPanel/releases/download/v1.0.0/CopyPartyPanel-1.0.0-src.zip>

源码包同时保存在本目录（`CopyPartyPanel-1.0.0-src.zip`）。重新构建步骤见仓库根目录的 `README.md`。
