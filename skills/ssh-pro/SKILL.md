---
name: ssh-pro
description: "Use for SSH operations beyond the basics: test connectivity to a server (ssh_test), list a remote directory (ssh_ls), import hosts from ~/.ssh/config (ssh_import), check known_hosts fingerprints (ssh_keyscan), or run one command across many servers (ssh_multi_exec). Complements the base dsh-ssh plugin's ssh_exec/ssh_upload/ssh_tunnel tools."
---

# SSH 增强运维（ssh-pro）

为 DeepSeek Harness 补齐 SSH 运维中**容易被忽略**的操作：连接测试、远程目录浏览、
ssh-config 导入、known_hosts 指纹检查、多主机批量执行。复用 dsh-ssh 的主机配置
（`~/.dsh/dsh-ssh.json`），不依赖原插件本体。

## 什么时候用

- 部署前测试服务器连通性（`ssh_test`）
- 查看远端目录内容、验证产物（`ssh_ls`）
- 首次配置：从 `~/.ssh/config` 批量导入主机（`ssh_import`）
- 首次连接新服务器前检查指纹（`ssh_keyscan`）
- 一条命令批量跑多台服务器（`ssh_multi_exec`，按别名/环境/标签过滤）

## 工具速查

| 工具 | 行为 | 典型场景 |
|---|---|---|
| `ssh_test` | 连接并跑 `true`，报延迟 | 部署前/改配置后 |
| `ssh_ls` | SFTP 列目录（名字/类型/大小/时间） | 验证产物 |
| `ssh_import` | 解析 `~/.ssh/config` 导入主机库 | 首次配置 |
| `ssh_keyscan` | 检查 known_hosts 是否有该主机 | 新服务器指纹确认 |
| `ssh_multi_exec` | 并发多主机执行同一条命令 | 批量运维 |

## 常用流程

```text
# 1. 首次配置：导入 ssh config
ssh_import

# 2. 测试连通
ssh_test alias=<主机别名>

# 3. 查看远端
ssh_ls alias=<别名> path=/var/www

# 4. 批量执行
ssh_multi_exec command="uptime" environment=production
ssh_multi_exec command="df -h" aliases=[web1,web2,web3]
ssh_multi_exec command="systemctl restart nginx" tags=[web]
```

## 注意事项

- **主机需先在 GUI（dsh-ssh 侧边栏）或 `~/.dsh/dsh-ssh.json` 中配置**；未配置的别名会报 unknown alias。
- `ssh_import` 会**写入** `~/.dsh/dsh-ssh.json`（0600 权限），跳过已存在的别名和通配符模式。
- `ssh_keyscan` 只读检查 known_hosts；发现"新主机"提示时，向用户确认指纹再继续。
- `ssh_multi_exec` 输出原样返回（可能含敏感信息）；`env` 等命令会把远端环境变量带回对话。
- 密码/passphrase 存在 0600 的主机库里，工具从不把密钥写进日志。

## 配置（cordis.yml）

```yaml
- insert:
    - id: ssh-pro
      name: './src/index.js'
      config:
        storePath: ~/.dsh/dsh-ssh.json
        sshConfigPath: ~/.ssh/config
        timeoutMs: 30000
```
