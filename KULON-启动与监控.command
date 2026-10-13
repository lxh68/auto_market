#!/bin/zsh
set -e
cd /Users/allenlang/n8n项目

if /usr/bin/python3 scripts/kulon-control.py start; then
  open 'http://127.0.0.1:8791/'
  echo 'KULON 已就绪。监控面板已在浏览器打开。'
else
  echo '启动未完成。请查看上方原因；现有服务不会被强制替换。'
  read '?按回车关闭窗口。'
  exit 1
fi
