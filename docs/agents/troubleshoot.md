# wx-bot 断线排查

> 先读仓库根目录的 [AGENTS.md](../../AGENTS.md)：其中的「通用规则」同样适用，本文不再重复。

用户说收不到微信消息，或 hook 因「wx-bot 异常」唤醒你时执行。先运行：

```bash
~/.local/bin/wx-bot health --grace 0
```

按输出处理（改完都要重启服务，再跑一次 `health` 直到退出码为 0）：

| 输出 | 原因 | 处理 |
| --- | --- | --- |
| `login expired` / `not logged in` | 登录过期 | 重新扫码登录（[Grok 第 6 步](grok.md#安装步骤) / [Muse 第 3 步](muse.md)），然后重启服务 |
| `wx-bot run is not running` | 服务没在运行 | 按下方「服务没在运行」处理 |
| `the service has no proxy but this shell uses …` | 服务没带代理，连不上微信 | 按 [Muse 第 2 步](muse.md) 的命令把代理变量写进 `~/.config/wx-bot/env` |
| `the service uses proxy A but this shell uses B` 或 `if its credentials changed` | 代理地址或密码换了 | 同上，重新写一遍 env 文件 |
| `stalled` 或其他 `failing` | 卡住或网络问题 | 重启服务；仍不行把输出告诉用户 |

重启服务：Muse 用 `sudo systemctl restart wx-bot`，Grok 用 `systemctl --user restart wx-bot`。断线期间发来的消息一般会在恢复后补收。

## 服务没在运行

先确认你是 Muse 还是 Grok（[AGENTS.md](../../AGENTS.md)），**只执行自己那一节**。Grok 的 unit 在 `~/.config/systemd/user/wx-bot.service`（[Grok 第 1 步](grok.md) `./install.sh --service`），机器上本来就没有 `/etc/systemd/system/wx-bot.service`，`systemctl cat wx-bot`（不加 `--user`）找不到是正常的，不要去装 Muse 的系统 unit。Muse 不要跑 `install.sh --service`。

### Muse

```bash
systemctl cat wx-bot
```

**找得到 unit：**

```bash
systemctl status wx-bot --no-pager
journalctl -u wx-bot -n 50
sudo systemctl restart wx-bot
```

修好后运行 `~/.local/bin/wx-bot health --recovery-check`；必须实际输出 `ready`，不能仅凭进程启动判断。

**找不到 unit**：运行环境替换可能清掉 `/etc`。先确认持久 home 下配置、程序和原有登录态仍在，并确认没有另一个进程管理该实例。经授权，用同一已验证安装版本里的 [Muse systemd 单元](../../adapters/muse/wx-bot.service) 按 [Muse 第 4 步](muse.md) 恢复，只保留一个管理器。只有状态仍在且授权有效时才无需扫码。

### Grok

```bash
systemctl --user cat wx-bot
```

**找得到 unit：**

```bash
systemctl --user status wx-bot --no-pager
journalctl --user -u wx-bot -n 50
systemctl --user restart wx-bot
```

修好后运行 `~/.local/bin/wx-bot health --recovery-check`；必须实际输出 `ready`，不能仅凭进程启动判断。

**找不到 unit：** 先确认机器确实支持 systemd 用户管理器，再从同一已验证版本恢复用户 unit。只有明确要开机启动时才执行下面两步：

```bash
systemctl --user enable --now wx-bot
loginctl show-user "$(id -un)" -p Linger
```

`Linger` 应为 `yes`，否则仍可能要等登录后才启动。确认 `wx-bot health --recovery-check` 输出 `ready`。原持久登录态仍在且授权有效时不需要重新扫码。

**不能用 systemd**（没有 `systemctl`，或宿主未用 systemd 启动）：改用宿主支持的持久服务管理器。没有这类入口时，不承诺开机恢复。`wx-bot-keepalive` 默认只诊断，不会另起后台进程：`ok` 表示轮询成功，`pending:` 表示尚未确认就绪，`NEED_USER:` 表示需要排查或授权。

## 二维码扫了提示过期

二维码约 2 分钟有效。让用户看到的图片必须是日志里**最新**的那张，并且登录进程还在：

```bash
grep "QR " ~/wx-bot-login.log          # 最新一行的 QR #n、id、expires_at（UTC）
pgrep -af "wx-bot login"               # 必须有输出；没有说明登录进程已结束，要重新执行登录命令
ls -l --time-style=full-iso ~/workspace/*qr*.png
date -u
```

- 你发出的消息里写的 id，要和最新 `QR PNG:` 路径里的 id 一致，且当前时间早于 `expires_at`。
- 聊天界面可能按路径缓存图片：只发日志里给出的路径，**不要**复制或改名；v0.4.7 起文件名带二维码 id，不会和以前的重名。
