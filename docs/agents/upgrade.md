# wx-bot 维护版升级

维护版与原上游（`lawrencewzen/wx-bot`）独立发布。先确认当前安装来源与目标版本。没有维护制品或访问权限时停止，不回退到上游。

1. **保留状态**：在可恢复的卷上保留配置、会话、收件箱和媒体；不要把快照上传到仓库。升级不替代已过期会话的重新授权。
2. **准备同标签的制品**：有权限的运营方通过 GitHub 正常登录或发行工具，选中 `linxMeng23/wx-bot-dev` 的固定标签 `vX.Y.Z`，下载平台二进制、`wx-bot-keepalive` 和 `checksums.txt`，将它们放到服务主机上的本地目录。哈希用于校验文件完整性，不是签名；它无法代替对可信来源的核对。没有带哈希的 keepalive 的旧发行不支持此流程。
3. **从同标签维护版 checkout 安装**：

   ```bash
   WXBOT_ARTIFACT_DIR=/path/to/vX.Y.Z ./install.sh --version vX.Y.Z --no-restart
   wx-bot version
   wx-bot health --recovery-check
   ```

   缺件、校验失败或二进制报告的版本不符时停止。此命令只换制品，不重启服务。确认目标服务允许重启后，由已选定的管理器执行一次重启，不另起进程。以 `ready` 和一轮本人微信收发验收，而不是仅看进程运行。
4. **可选的显式镜像**：只有运营方已提供可信维护版发行镜像时，才用 `WXBOT_RELEASE_BASE=https://mirror.example/releases wx-bot update --version vX.Y.Z`。镜像须自己在 `/download/vX.Y.Z/` 下直接提供同版本文件，不接受重定向。URL 不嵌入凭据；需鉴权的发行走第 2 步。`wx-bot update --check --version vX.Y.Z` 只对比已安装版本，不请求网络或验证制品。

**回滚**：使用已验证的旧维护版标签、制品和匹配的 checkout，保留状态卷。涉及数据格式时先核对向后兼容性或验证恢复流程，不覆盖升级后产生的新消息。Docker 版回到已验收的固定维护镜像摘要，不删除原卷。
