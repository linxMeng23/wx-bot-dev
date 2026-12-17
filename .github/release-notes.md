## 维护版 __VERSION__

请先确认发行仓库是 `linxMeng23/wx-bot-dev`。由有权限的运营方准备同标签的平台二进制、`wx-bot-keepalive` 与 `checksums.txt`，再从同标签 checkout 固定版本安装：

```bash
WXBOT_ARTIFACT_DIR=/path/to/__VERSION__ ./install.sh --version __VERSION__
wx-bot version
wx-bot health --recovery-check
```

详见[维护版安装、升级与回滚](https://github.com/linxMeng23/wx-bot-dev/blob/__VERSION__/docs/agents/upgrade.md)。不要从上游下载同名文件来替代。
