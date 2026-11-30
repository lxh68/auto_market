# KULON 问卷 · 阿里云 ECS 部署（照做版）

> 目标：把问卷网页 + 回传服务部署到你的 ECS（114.55.113.138 / Ubuntu 22.04），浏览器访问 `http://114.55.113.138` 就能填问卷、提交后邮件回传 marketing@kulon.com。
> 本文档按"你自己一步步照做"编写；我远程部署时执行的就是下面这些命令。命令直接复制即可。
> ⚠️ 文档里不写服务器密码（自己填）。**部署完成后建议在阿里云控制台改掉 root 密码**。

---

## 第 0 步 · 准备文件（5 个）

都在 `问卷网页部署/` 目录里，先确认齐了：

| 文件 | 作用 |
|---|---|
| `index.html` | 问卷网页（含交互打分、低分追问框） |
| `submit-server.py` | 接收提交 + 发回传邮件（纯 Python 标准库） |
| `mail-config.json` | 邮箱凭证（**含授权码，绝不能外传**） |
| `kulon-banner.jpg` | 顶栏公司照片 |
| `kulon-footer.jpg` | 结尾公司图（设计部做的那张） |

## 第 1 步 · 连上服务器

本机终端（Mac 按 `⌘+空格` 输"终端"）：

```bash
ssh root@114.55.113.138
# 输入 root 密码（输入时屏幕不显示，输完回车）
```

看到 `root@launch-advisor-...:~#` 就是连上了。以下命令都在服务器上执行（除非注明"本机"）。

## 第 2 步 · 创建目录并上传文件

服务器上：

```bash
mkdir -p /opt/kulon-survey
```

**另开一个本机终端**（不要退出 ssh），执行（把 `问卷网页部署` 的实际路径替换进去）：

```bash
cd "/Users/allenlang/n8n项目/问卷网页部署"
scp index.html submit-server.py mail-config.json kulon-banner.jpg kulon-footer.jpg root@114.55.113.138:/opt/kulon-survey/
```

## 第 3 步 · 权限（重要）

服务器上：

```bash
chmod 600 /opt/kulon-survey/mail-config.json
chmod +x /opt/kulon-survey/submit-server.py
ls -la /opt/kulon-survey/
```

确认 `mail-config.json` 权限是 `-rw-------`（600）。

## 第 4 步 · 装成系统服务（开机自启 + 崩溃自动拉起）

服务器上，写服务文件：

```bash
cat > /etc/systemd/system/kulon-survey.service <<'EOF'
[Unit]
Description=KULON Survey Receiver
After=network.target

[Service]
ExecStart=/usr/bin/python3 /opt/kulon-survey/submit-server.py --host 0.0.0.0 --port 80
WorkingDirectory=/opt/kulon-survey
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
```

启用并启动：

```bash
systemctl daemon-reload
systemctl enable --now kulon-survey
systemctl status kulon-survey
```

`status` 显示 `active (running)` 即成功。

## 第 5 步 · 验证

服务器上：

```bash
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1/          # 期待 200
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1/mail-config.json  # 期待 403（防泄露）
```

**本机**浏览器打开 `http://114.55.113.138` → 问卷出现 → 随便打分提交 → marketing@kulon.com 收到回传。

## 第 6 步 · 如果外网打不开（安全组）

本机浏览器打不开、但服务器上 curl 是 200 → 是**阿里云安全组没放行 80**：

1. 阿里云控制台 → 云服务器 ECS → 实例 → 点实例名 `launch-advisor-20260808`
2. 「安全组」标签页 → 点安全组 ID 进入 → 「入方向」→ 添加规则：
   - 协议类型：自定义 TCP；端口范围：`80/80`；授权对象：`0.0.0.0/0`
   - （以后上 HTTPS 再加一条 `443/443`）
3. 保存后立即生效，本机再刷新浏览器。

## 第 7 步 · 域名（拍板后执行；建议 survey.kulon.com）

1. 阿里云 → 域名 → kulon.com → 「解析」→ 添加记录：
   - 记录类型 `A`；主机记录 `survey`；记录值 `114.55.113.138`
   - （现有 MX/SPF/Brevo 记录都不用动，邮件不受影响）
2. ⚠️ **ICP 备案门槛**：域名解析到大陆 ECS 的 80/443 要求已备案。kulon.com 目前网站放在海外（通配解析 162.241.225.21），大概率**没备案**——没备案时访问会看到阿里云"未备案"拦截页。届时二选一：
   - 走阿里云 ICP 备案（企业主体，约 1～3 周，控制台"备案"入口）
   - 或问卷继续用 IP / 海外承载
3. 备案通过后上 HTTPS（浏览器不标"不安全"，客户更信任）：

```bash
apt install -y nginx certbot python3-certbot-nginx
# nginx 反代 80 → 8080，把服务端口改 8080 后：
certbot --nginx -d survey.kulon.com
```

（到这步可以叫我远程做。）

---

## 常用运维命令

```bash
systemctl restart kulon-survey     # 重启服务（改完代码/配置后）
journalctl -u kulon-survey -n 50   # 看最近 50 行日志（查报错）
systemctl stop kulon-survey        # 停服务
```

## 安全提醒（记牢）

1. **`mail-config.json` 里有邮箱授权码**——权限必须 600；不要放进任何 Git/网盘/聊天。
2. 部署完**改 root 密码**（阿里云控制台 ECS 实例 →「重置密码」，改完要重启实例生效）。
3. 服务里有防机器人（蜜罐）和限流（同 IP 每小时 5 次），不用额外装防火墙。
4. `submit-server.py` 的静态服务白名单会拒绝一切非网页/图片文件，`mail-config.json` 永远 403——已测。

## 出问题速查

| 现象 | 原因 | 处理 |
|---|---|---|
| 浏览器打不开 | 安全组没放行 80 | 第 6 步 |
| 提交没回传邮件 | 看日志 `journalctl -u kulon-survey -n 50` | 把报错发我 |
| 页面能开但样式乱 | 文件没传全 | 重新 scp 五个文件 |
| 改了代码没生效 | 服务没重启 | `systemctl restart kulon-survey` |
| 提示"未备案" | 域名未 ICP 备案 | 先用 IP 访问 / 走备案 |
