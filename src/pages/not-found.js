'use strict';

// 404 页面：国服用户常见问题是把 OBS 浏览器源填成了错误路径或只填了半截地址。
// 这里直接显示当前端口、请求路径和所有可用页面，避免只看到一个 "Not found"。
const { htmlShell, escapeHtml } = require('./html');

function notFoundPage(port, requestPath) {
  const base = 'http://127.0.0.1:' + encodeURIComponent(String(port || '3210'));
  const links = [
    ['控台', '/'],
    ['聚合舞台（OBS 单源）', '/broadcast/stage'],
    ['BP 页面', '/overlay/bp'],
    ['局内顶部比分条', '/overlay/ingame-top'],
    ['局内底部选手条', '/overlay/ingame-bottom'],
    ['赛后数据页', '/overlay/postgame'],
    ['HUD 广播', '/overlay/hud-broadcast'],
    ['HUD 校准', '/overlay/hud-calibrate'],
    ['HUD 排版编辑器', '/overlay/hud-editor']
  ];
  const items = links.map(pair => '<li><a href="' + pair[1] + '">' + escapeHtml(pair[0]) + '</a><code>' + escapeHtml(base + pair[1]) + '</code></li>').join('');
  const body = '<style>'
    + 'body{margin:0;background:#0b0f16;color:#e8edf5;font:14px/1.6 "Segoe UI",system-ui,sans-serif}'
    + '.nf{max-width:760px;margin:48px auto;padding:0 24px}'
    + '.nf h1{font-size:22px;margin:0 0 4px}'
    + '.nf .code{color:#f0b44c;font-family:Consolas,monospace}'
    + '.nf .hint{color:#9aa7ba;margin:12px 0 20px}'
    + '.nf ul{list-style:none;padding:0;margin:0}'
    + '.nf li{padding:9px 12px;border:1px solid #263043;border-radius:8px;margin-bottom:8px;background:#111826}'
    + '.nf a{color:#7fc7ff;text-decoration:none;margin-right:10px}'
    + '.nf code{color:#9aa7ba;font-size:12px;word-break:break-all}'
    + '</style>'
    + '<main class="nf"><h1>404 · 没有这个页面</h1>'
    + '<p>当前 Khada Jhin 服务端口：<b class="code">' + escapeHtml(base) + '</b></p>'
    + '<p>请求路径：<span class="code">' + escapeHtml(requestPath || '/') + '</span></p>'
    + '<p class="hint">如果这是 OBS 浏览器源，请确认填的是下面的完整地址（包含 http://127.0.0.1:' + escapeHtml(String(port || '3210')) + ' 和页面路径）。旧版路径会自动跳转，若仍 404 请从下列地址重选。</p>'
    + '<ul>' + items + '</ul></main>';
  return htmlShell('404 · Khada Jhin', body);
}

module.exports = { notFoundPage };
