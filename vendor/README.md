# 可选二进制（不提交到仓库）

程序运行不依赖它们；只有「盘符挂载」需要：

- `vendor/rclone/rclone.exe` — rclone v1.76.1 windows-amd64
  <https://github.com/rclone/rclone/releases/download/v1.76.1/rclone-v1.76.1-windows-amd64.zip>
- `vendor/winfsp/winfsp-2.2.26215.msi` — WinFsp 2.2
  <https://winfsp.dev/rel/>

放入对应路径后重新执行 `node build/package.js` 即可打进安装包。
