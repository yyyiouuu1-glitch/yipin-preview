#!/usr/bin/env node
/**
 * 壹品整装 · 企微巡检照片自动同步轻量守护服务（零第三方依赖，内存占用 <30MB）
 *
 * 适用场景：直接运行在 2核2G 广州云服务器上，配合 Nginx 反代 /api/：
 *   - 每 3 分钟自动拉取企业微信「汇报」里的工地巡检照片
 *   - 自动把房号脱敏（3栋 1902 -> 3栋 19**）
 *   - 图片直接存到 /var/www/yipin/uploads/patrols/，由 Nginx 本地秒速分发
 *   - 自动推送巡检播报卡片到企业微信内部群机器人
 *   - 对小程序提供 GET /api/erp/patrols 实时巡检数据接口
 */
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";

const PORT = Number(process.env.WECOM_SERVER_PORT || 3001);
const WEB_ROOT = process.env.YIPIN_WEB_ROOT || "/var/www/yipin";
const UPLOAD_DIR = path.join(WEB_ROOT, "uploads", "patrols");
const DATA_FILE = path.join(WEB_ROOT, "data", "wecom-patrols.json");
const POLL_MS = Number(process.env.WECOM_POLL_MS || 180_000); // 默认每 3 分钟同步一次
const WECOM_API = "https://qyapi.weixin.qq.com/cgi-bin";

let tokenCache = { token: "", expiresAt: 0 };

function maskUnit(raw = "") {
  if (!raw) return "";
  let out = String(raw).replace(/\d+\s*[楼层Ff]\s*\d*\s*[室房号]?/g, "****");
  out = out.replace(/(?<!\d)(?:\d{3,4}|\d{1,2}\*{2}|\*{2}\d{1,2})(?!\d)/g, "****");
  return out.replace(/(\*{4}\s*){2,}/g, "**** ").replace(/\s+/g, " ").trim();
}

function formatYmd(sec) {
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

async function getToken(corpId, secret) {
  if (tokenCache.token && Date.now() < tokenCache.expiresAt) return tokenCache.token;
  const r = await fetch(
    `${WECOM_API}/gettoken?corpid=${encodeURIComponent(corpId)}&corpsecret=${encodeURIComponent(secret)}`
  );
  const d = await r.json();
  if (d.errcode !== 0 || !d.access_token) throw new Error(`gettoken failed: ${d.errcode} ${d.errmsg}`);
  tokenCache = { token: d.access_token, expiresAt: Date.now() + Math.max(300, (d.expires_in || 7200) - 300) * 1000 };
  return d.access_token;
}

async function loadSaved() {
  try {
    const raw = await fs.readFile(DATA_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function pickField(contents, keys) {
  for (const item of contents || []) {
    const label = (item.title || []).map((t) => t.text || "").join("");
    if (!keys.some((k) => label.includes(k))) continue;
    if (item.value?.text?.trim()) return item.value.text.trim();
    const sel = (item.value?.selector?.options || [])
      .map((o) => (o.value || []).map((v) => v.text || "").join(""))
      .filter(Boolean)
      .join(" / ");
    if (sel) return sel;
  }
  return "";
}

function pickFiles(contents) {
  const out = [];
  for (const item of contents || []) {
    for (const f of item.value?.files || []) {
      if (f.file_id) out.push(f.file_id);
    }
  }
  return out;
}

async function downloadPhoto(token, mediaId, stem) {
  const r = await fetch(
    `${WECOM_API}/media/get?access_token=${encodeURIComponent(token)}&media_id=${encodeURIComponent(mediaId)}`
  );
  if (!r.ok) return null;
  const ct = (r.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("application/json")) return null;
  const ext = ct.includes("png") ? "png" : ct.includes("webp") ? "webp" : "jpg";
  const name = `${stem}.${ext}`;
  await fs.mkdir(UPLOAD_DIR, { recursive: true });
  await fs.writeFile(path.join(UPLOAD_DIR, name), Buffer.from(await r.arrayBuffer()));
  return `/uploads/patrols/${name}`;
}

async function pushRobot(webhook, patrol) {
  if (!webhook) return;
  const preview = process.env.WECOM_PREVIEW_URL || "";
  const link = preview ? `\n> [查看小程序工地实景](${preview})` : "";
  await fetch(webhook, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      msgtype: "markdown",
      markdown: {
        content: [
          `### 🏗 壹品整装 · 新工地巡检已自动同步`,
          `> **小区**：${patrol.community} ${patrol.unit}`,
          `> **阶段**：${patrol.stage} · **日期**：${patrol.sentAt}`,
          `> **质检员**：${patrol.inspector}`,
          `> **说明**：${patrol.summary}`,
          `> **实拍**：已同步 ${patrol.photos.length} 张照片${link}`
        ].join("\n")
      }
    })
  }).catch(() => {});
}

async function syncOnce() {
  const corpId = (process.env.WECOM_CORP_ID || "").trim();
  const secret = (process.env.WECOM_JOURNAL_SECRET || "").trim();
  const templateId = (process.env.WECOM_JOURNAL_TEMPLATE_ID || "").trim();
  const webhook = (process.env.WECOM_ROBOT_WEBHOOK || "").trim();
  const existing = await loadSaved();

  if (!corpId || !secret) {
    return { ok: true, synced: 0, total: existing.length, message: "未配置企微密钥，等待填入 .env" };
  }

  const token = await getToken(corpId, secret);
  const nowSec = Math.floor(Date.now() / 1000);
  const body = { starttime: nowSec - 7 * 86400, endtime: nowSec, cursor: 0, limit: 50 };
  if (templateId) body.filters = [{ key: "template_id", value: templateId }];

  const listRes = await fetch(`${WECOM_API}/oa/journal/get_record_list?access_token=${encodeURIComponent(token)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const listData = await listRes.json();
  if (listData.errcode !== 0) throw new Error(`get_record_list: ${listData.errcode} ${listData.errmsg}`);

  const seen = new Set(existing.map((x) => x.id));
  const added = [];

  for (const uuid of listData.journaluuid_list || []) {
    const id = `wecom-${uuid}`;
    if (seen.has(id)) continue;

    const detRes = await fetch(`${WECOM_API}/oa/journal/get_record_detail?access_token=${encodeURIComponent(token)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ journaluuid: uuid })
    });
    const detData = await detRes.json();
    if (detData.errcode !== 0 || !detData.info) continue;

    const contents = detData.info.apply_data?.contents || [];
    const community = pickField(contents, ["小区", "楼盘", "项目"]) || "佛山在施工地";
    const unit = maskUnit(pickField(contents, ["房号", "栋", "单元"]));
    const stage = pickField(contents, ["阶段", "工序", "进度"]) || "现场巡检";
    const summary = pickField(contents, ["说明", "备注", "内容", "巡检"]) || "质检现场实拍已上传，施工符合壹品工艺标准。";
    const fileIds = pickFiles(contents);

    const photos = [];
    for (let i = 0; i < Math.min(fileIds.length, 18); i += 1) {
      const url = await downloadPhoto(token, fileIds[i], `${uuid.slice(0, 12)}-${i + 1}`);
      if (url) photos.push(url);
    }
    if (photos.length === 0) continue;

    const patrol = {
      id,
      community,
      unit,
      stage,
      inspector: detData.info.submitter?.userid ? `质检 · ${detData.info.submitter.userid}` : "壹品工程质检",
      manager: "直管项目经理",
      sentAt: formatYmd(detData.info.report_time || nowSec),
      summary,
      photos,
      groupName: `${community} 施工服务群`
    };
    added.push(patrol);
    seen.add(id);
    await pushRobot(webhook, patrol);
  }

  if (added.length > 0) {
    const merged = [...added, ...existing].slice(0, 200);
    await fs.mkdir(path.dirname(DATA_FILE), { recursive: true });
    await fs.writeFile(DATA_FILE, JSON.stringify(merged, null, 2), "utf8");
    console.log(`[wecom-sync] synced ${added.length} new patrol(s), total=${merged.length}`);
    return { ok: true, synced: added.length, total: merged.length };
  }
  return { ok: true, synced: 0, total: existing.length };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (url.pathname === "/api/erp/patrols") {
    const patrols = await loadSaved();
    res.end(
      JSON.stringify({
        source: patrols.length > 0 ? "wecom" : "local",
        syncedAt: new Date().toISOString(),
        count: patrols.length,
        patrols
      })
    );
    return;
  }

  if (url.pathname === "/api/wecom/sync-patrols") {
    try {
      const result = await syncOnce();
      res.end(JSON.stringify(result));
    } catch (e) {
      res.statusCode = 500;
      res.end(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    }
    return;
  }

  res.statusCode = 404;
  res.end(JSON.stringify({ ok: false, error: "Not found" }));
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[wecom-patrol-server] listening on http://127.0.0.1:${PORT}`);
  syncOnce().catch((e) => console.error("[wecom-sync] initial error:", e.message));
  setInterval(() => {
    syncOnce().catch((e) => console.error("[wecom-sync] poll error:", e.message));
  }, POLL_MS);
});
