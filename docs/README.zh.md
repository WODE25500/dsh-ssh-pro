# dsh-ssh-pro 文档

## 快速上手

1. 确保主机已配置（dsh-ssh GUI 或 `~/.dsh/dsh-ssh.json`）
2. 安装插件（见根 README）
3. 问 agent："ssh_test 测试 web1 连通性，ssh_ls 看 /var/www"

## 工具详解

### ssh_test — 连接测试
部署前或改配置后快速验证。返回 `OK (N ms)` 或 `FAILED (N ms) — 错误`。

### ssh_ls — 远程目录浏览
SFTP 列目录，返回 `type size mtime name` 表格。验证部署产物、探查服务器结构。

### ssh_import — 从 ~/.ssh/config 导入
解析 `Host/HostName/User/Port/IdentityFile/ProxyJump`，写入主机库。
- 跳过已存在的别名
- 跳过通配符模式（`Host *.example.com`）
- 未指定 User 时用当前用户名

### ssh_keyscan — known_hosts 指纹检查
只读检查。新主机提示"NOT in known_hosts"时，先让用户确认指纹再继续连接。

### ssh_multi_exec — 多主机批量执行
```text
ssh_multi_exec command="uptime"                                   # 全部主机
ssh_multi_exec command="df -h" aliases=[web1,web2]                # 指定
ssh_multi_exec command="systemctl restart nginx" tags=[web]       # 按标签
ssh_multi_exec command="df -h" environment=production maxWorkers=4 # 按环境+并发
```

## 常见问题

- **unknown alias**：主机没在 `~/.dsh/dsh-ssh.json` 里。先 `ssh_import` 或用 GUI 添加。
- **首次连接警告**：known_hosts 没有该主机。确认指纹（可与服务器管理员核对）后继续。
- **批量输出敏感**：`env`/`cat .env` 会把远端环境带回对话，注意脱敏。
