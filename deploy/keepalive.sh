#!/bin/sh
# Periodic health check. The chosen supervisor, not this script, owns boot/start.
# Set WXBOT_SUPERVISOR=systemd-user or systemd-system to permit a stalled active
# unit to be restarted. With no selection, operate in observe-only mode.
set -u
WXBOT="${WXBOT:-$HOME/.local/bin/wx-bot}"
ENVFILE="${HOME}/.config/wx-bot/env"
OWNER="${WXBOT_SUPERVISOR:-observe}"

need_user() { printf 'NEED_USER: %s\n' "$1"; exit 1; }
pending() { printf 'pending: %s\n' "$1"; exit 0; }

# The config may reference variables from the installation's trusted env file.
if [ -f "$ENVFILE" ]; then
	set -a
	. "$ENVFILE"
	set +a
fi

case "$OWNER" in
	observe|systemd-user|systemd-system) ;;
	*) need_user "未知的 WXBOT_SUPERVISOR；请选择 observe、systemd-user 或 systemd-system。" ;;
esac

[ -x "$WXBOT" ] || need_user "wx-bot 程序不存在或不可执行；请用本项目固定版本重新安装。"

health() { "$WXBOT" health --recovery-check "$@" 2>/dev/null; }
manager() {
	if [ "$OWNER" = systemd-user ]; then systemctl --user "$@"
	else systemctl "$@"
	fi
}
check() {
	state="$(health "$@")"
	rc=$?
	case "$rc:$state" in
		0:ready) echo "ok"; exit 0 ;;
		3:starting|3:failing) pending "等待微信轮询成功（$state）。" ;;
		5:not_running) need_user "未检测到轮询；检查服务状态。保活不会启动已停止的服务。" ;;
		6:login_expired|6:login_required) need_user "登录无效；请本人重新扫码，然后重启服务。" ;;
		4:stalled) ;;
		*) need_user "健康检查不可用；请检查配置和 wx-bot 版本。" ;;
	esac
}
check
[ "$OWNER" != observe ] || need_user "轮询已卡住；请检查已配置的服务。"
command -v flock >/dev/null 2>&1 || need_user "未找到 flock；不执行并发不安全的重启。"
command -v systemctl >/dev/null 2>&1 || need_user "无法访问 systemd；不会另起备用进程。"
umask 077
LOCK_DIR="${HOME}/.local/state/wx-bot"
mkdir -p "$LOCK_DIR" || need_user "无法创建保活锁目录。"
# Explicit subshell: a failed fd redirection can terminate POSIX shells before
# running a command. The outer status turns all failures into fixed text.
(
	flock -n -E 75 9 || exit "$?"
	check
	# try-restart is intentionally a no-op for inactive services, including a
	# deliberate stop that lands between the check and the manager request.
	manager --quiet is-active wx-bot.service || exit 76
	pid="$(manager show --property=MainPID --value wx-bot.service)" || exit 76
	case "$pid" in
		""|0|*[!0-9]*) exit 76 ;;
	esac
	check --expected-pid "$pid"
	manager try-restart wx-bot.service >/dev/null 2>&1 || exit 77
	printf 'pending: %s 已处理重启请求；尚未验证服务重启或微信轮询。\n' "$OWNER"
) 9>"$LOCK_DIR/keepalive.lock" 2>/dev/null
case "$?" in
	0) ;;
	75) pending "另一次保活检查正在处理。" ;;
	76) need_user "选定服务未运行；不会自动启动或切换管理器。" ;;
	77) need_user "选定服务无法重启；不会切换管理器或另起进程。" ;;
	*) need_user "保活锁或健康检查失败。" ;;
esac
