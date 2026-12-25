/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 鲸语· 桌宠设置页：六个页签，读 /api/state，保存 POST /api/settings。
"use strict";

const $ = (id) => document.getElementById(id);
const state = { data: null, selected: new Set(), tab: "appearance", pairing: {}, sceneDraft: {} };

const SCENES = [
  { key: "hover_greeting", role: "hoverGreeting", label: "鼠标停留招手", setting: "hoverGreeting", line: "hoverGreeting" },
  { key: "head_pat", role: "headPat", label: "头顶揉动摸头", setting: "headPat", line: "headPat" },
  { key: "window_peek", role: "windowPeek", label: "窗口边缘偶遇", setting: "windowPeek", line: "windowPeek" },
];
const ROLE_LABELS = {
  idle: "待机", walkLeft: "向左溜达", walkRight: "向右溜达", peek: "贴边探头",
  hoverGreeting: "鼠标停留招手", headPat: "头顶揉动摸头", windowPeek: "窗口边缘偶遇",
  observe: "观察", stretch: "舒展筋骨", play: "自己玩一会儿", rest: "原地休息",
  nap: "打盹", discover: "发现东西", celebrate: "庆祝", stroll: "慢慢溜达",
};
const METER_KEYS = [
  { key: "energy", label: "精力" },
  { key: "sleepiness", label: "困意" },
  { key: "mood", label: "心情" },
  { key: "curiosity", label: "好奇" },
];

// 小数只留两位，免得 0.7 显示成 0.7000000000000001
function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

async function api(path, options) {
  const response = await fetch(path, { cache: "no-store", ...options });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = null; }
  if (!response.ok) throw Error((data && data.error) || `请求失败（${response.status}）`);
  return data;
}

function setStatus(text, tone = "info") {
  const node = $("saveStatus");
  node.textContent = text || "";
  node.dataset.tone = tone;
}

function showTab(name) {
  state.tab = name;
  for (const button of document.querySelectorAll("#tabs button")) {
    button.setAttribute("aria-pressed", String(button.dataset.tab === name));
  }
  for (const panel of document.querySelectorAll("[data-panel]")) {
    panel.hidden = panel.dataset.panel !== name;
  }
}

function fillForm(data) {
  const s = data.settings;
  const pack = $("pack");
  pack.textContent = "";
  for (const item of data.packs || []) {
    const option = document.createElement("option");
    option.value = item.id;
    option.textContent = item.name || item.id;
    pack.append(option);
  }
  if (![...pack.options].some((option) => option.value === s.pack)) {
    const option = document.createElement("option");
    option.value = s.pack;
    option.textContent = s.pack;
    pack.append(option);
  }
  pack.value = s.pack;
  $("scale").value = String(round2(s.scale));
  $("alwaysOnTop").checked = s.alwaysOnTop === true;
  $("touch").checked = s.touch === true;
  $("contextMenu").checked = s.contextMenu === true;
  $("idleWalk").checked = s.idleWalk === true;
  $("bubbleMaxChars").value = String(s.bubbleMaxChars);
  $("dwellMultiplier").value = String(round2(s.dwellMultiplier));
  $("historyFirstPage").value = String(s.historyFirstPage);
  $("electronMirror").value = s.electronMirror || "";

  const inter = s.interactions || {};
  $("hoverGreeting").checked = inter.hoverGreeting === true;
  $("headPat").checked = inter.headPat === true;
  $("reactionSpeech").checked = inter.speech === true;
  $("cooldownScale").value = String(round2(inter.cooldownScale ?? 1));
  const capabilities = data.capabilities || [];
  const windowCap = capabilities.find((item) => item.id === "window.geometry");
  const windowGranted = windowCap && windowCap.status !== "not_authorized";
  $("windowPeek").disabled = !windowGranted;
  $("windowPeek").checked = inter.windowPeek === true && windowGranted === true;
  $("windowPeekHint").textContent = windowGranted
    ? (windowCap.status === "not_implemented"
      ? "已获得沙箱授权，但当前版本尚未实现前台窗口采样。"
      : "已获得沙箱授权。")
    : "等待 WhaleLife 沙箱授权「窗口边缘偶遇（只读前台窗口矩形）」后才可启用；未授权时不采样任何窗口信息。";

  const life = s.life || {};
  $("lifeEnabled").checked = life.enabled === true;
  $("quietMode").checked = life.quietMode === true;
  $("aiPlan").disabled = data.aiPlanSupported !== true;
  $("aiPlan").checked = life.aiPlan === true && data.aiPlanSupported === true;

  state.selected = new Set((s.featuredActions || []).map((id) => String(id)));
  state.pairing = { ...(data.roles || {}), ...(s.actionMap || {}) };
  state.sceneDraft = {
    hover_greeting: (s.lines && s.lines.hoverGreeting) || "",
    head_pat: (s.lines && s.lines.headPat) || "",
    window_peek: (s.lines && s.lines.windowPeek) || "",
  };
  renderFeatured();
  renderScenePairing();
  renderCapabilities();
  renderLife(data);
  renderExperience(data);

  const about = data.about || {};
  $("aboutVersion").textContent = about.version || "-";
  $("aboutLog").textContent = about.logPath || "-";
  $("aboutPort").textContent = about.port ? String(about.port) : "未监听";
  $("aboutConn").textContent = about.connected ? "已连接皮套" : "未连接";
  $("aboutData").textContent = about.dataDir || "-";
  renderElectronStatus(about);
}

function renderElectronStatus(about) {
  const el = $("electronStatus");
  const launchBtn = $("launchPetBtn");
  if (!el || !launchBtn) return;
  const info = (about && about.electron) || { status: "idle", message: "" };
  if (about && about.connected) {
    el.textContent = `皮套运行中（已连接，版本 ${about.version || "-"}）`;
  } else if (info.status === "downloading" || info.status === "extracting") {
    el.textContent = info.message || "正在准备桌面运行时…";
  } else if (info.status === "error") {
    el.textContent = info.message || "运行时准备失败，可点击按钮重试";
  } else if (info.status === "ready") {
    el.textContent = info.message || "运行时已就绪，等待皮套连接";
  } else {
    el.textContent = about && about.connected === false ? "未连接（可点击安装运行时并启动）" : "未启动";
  }
  const busy = info.status === "downloading" || info.status === "extracting";
  launchBtn.disabled = busy;
  launchBtn.textContent = busy ? "安装中…" : (about && about.connected ? "拉起新实例前请点重启" : "安装运行时并启动");
}

let runtimePollTimer = null;
async function pollRuntimeOnly() {
  try {
    const data = await api("/plugins/dafeiyu/api/state");
    if (!state.data) state.data = data;
    state.data.about = data.about;
    state.data.capabilities = data.capabilities || [];
    state.data.experience = data.experience || { recent: [] };
    state.data.lifeState = data.lifeState;
    $("aboutConn").textContent = data.about?.connected ? "已连接皮套" : "未连接";
    $("aboutPort").textContent = data.about?.port ? String(data.about.port) : "未监听";
    renderElectronStatus(data.about || {});
    renderCapabilities();
    renderLife(state.data);
    renderExperience(state.data);
    const busy = data.about?.electron?.status === "downloading" || data.about?.electron?.status === "extracting";
    if (busy || (!data.about?.connected && runtimePollTimer)) {
      runtimePollTimer = setTimeout(pollRuntimeOnly, 3000);
    } else {
      runtimePollTimer = null;
    }
  } catch {
    runtimePollTimer = setTimeout(pollRuntimeOnly, 5000);
  }
}

function scheduleRuntimePoll() {
  if (!runtimePollTimer) runtimePollTimer = setTimeout(pollRuntimeOnly, 1500);
}

async function controlDesktop(action) {
  try {
    const result = await api("/plugins/dafeiyu/api/electron", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action }),
    });
    if (result.about) {
      if (!state.data) state.data = result;
      state.data.about = result.about;
      renderElectronStatus(result.about);
    }
    setStatus(action === "stop" ? "已请求停止皮套" : action === "restart" ? "已请求重启皮套" : "已请求安装/启动桌面端", "ok");
  } catch (error) {
    setStatus(`桌面端操作失败：${error.message}`, "error");
  }
  scheduleRuntimePoll();
}

function renderFeatured() {
  const list = $("featuredList");
  const keyword = ($("actionSearch").value || "").trim().toLowerCase();
  const actions = (state.data && state.data.actions) || [];
  const groups = new Map();
  for (const action of actions) {
    const name = String(action.name || action.id || "");
    const category = String(action.category || "未分类");
    if (keyword && !name.toLowerCase().includes(keyword) && !category.toLowerCase().includes(keyword)) continue;
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push(action);
  }
  list.textContent = "";
  if (!groups.size) {
    const empty = document.createElement("div");
    empty.className = "action-empty";
    empty.textContent = actions.length ? "没有匹配的动作" : "还没有动作包";
    list.append(empty);
  }
  for (const [category, items] of groups) {
    const group = document.createElement("div");
    group.className = "action-group";
    const title = document.createElement("h3");
    title.textContent = category;
    group.append(title);
    const grid = document.createElement("div");
    grid.className = "items";
    for (const action of items) {
      const id = String(action.id || action.name);
      const label = document.createElement("label");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = state.selected.has(id);
      input.addEventListener("change", () => {
        if (input.checked) state.selected.add(id);
        else state.selected.delete(id);
        updateFeaturedCount();
      });
      const text = document.createElement("span");
      text.textContent = String(action.name || id);
      label.append(input, text);
      grid.append(label);
    }
    group.append(grid);
    list.append(group);
  }
  updateFeaturedCount();
}

function updateFeaturedCount() {
  const actions = (state.data && state.data.actions) || [];
  const known = new Set(actions.map((action) => String(action.id || action.name)));
  const count = [...state.selected].filter((id) => known.has(id)).length;
  $("featuredCount").textContent = `已选 ${count} 个精选动作；菜单按这个列表平铺显示。`;
}

function renderScenePairing() {
  const root = $("scenePairing");
  if (!root) return;
  root.textContent = "";
  const actions = (state.data && state.data.actions) || [];
  const capabilities = (state.data && state.data.capabilities) || [];
  const windowGranted = capabilities.some((item) => item.id === "window.geometry" && item.status !== "not_authorized");
  for (const scene of SCENES) {
    const card = document.createElement("div");
    card.className = "pairing-item";
    const title = document.createElement("h3");
    title.textContent = scene.label;
    card.append(title);

    const select = document.createElement("select");
    select.setAttribute("aria-label", `${scene.label} 动作`);
    const blank = document.createElement("option");
    blank.value = "";
    blank.textContent = "跟随内置默认动作";
    select.append(blank);
    for (const action of actions) {
      const option = document.createElement("option");
      option.value = String(action.id);
      option.textContent = String(action.name || action.id);
      select.append(option);
    }
    select.value = state.pairing[scene.role] || "";
    select.addEventListener("change", () => { state.pairing[scene.role] = select.value; });

    const line = document.createElement("input");
    line.type = "text";
    line.maxLength = 40;
    line.placeholder = "自定义短句（≤40 字，留空用内置）";
    line.setAttribute("aria-label", `${scene.label} 台词`);
    line.value = state.sceneDraft[scene.key] || "";
    line.addEventListener("input", () => { state.sceneDraft[scene.key] = line.value; });

    const preview = document.createElement("button");
    preview.type = "button";
    preview.textContent = "预览";
    if (scene.key === "window_peek" && !windowGranted) preview.disabled = true;
    preview.addEventListener("click", async () => {
      preview.disabled = true;
      try {
        const result = await api("/plugins/dafeiyu/api/preview", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            scene: scene.key,
            actionId: select.value || undefined,
            line: line.value || undefined,
          }),
        });
        setStatus(result.ok ? `已预览「${scene.label}」` : "皮套未连接，无法预览", result.ok ? "ok" : "error");
      } catch (error) {
        setStatus(`预览失败：${error.message}`, "error");
      } finally {
        preview.disabled = false;
      }
    });
    card.append(select, line, preview);
    root.append(card);
  }
}

function renderCapabilities() {
  const root = $("capabilityList");
  if (!root) return;
  root.textContent = "";
  const list = (state.data && state.data.capabilities) || [];
  if (!list.length) {
    root.textContent = "读取中…";
    return;
  }
  for (const item of list) {
    const row = document.createElement("div");
    row.className = "capability-row";
    const name = document.createElement("strong");
    name.textContent = item.label;
    const meta = document.createElement("small");
    meta.textContent = `${item.risk} · 所需沙箱权限：${item.permission}`;
    const badge = document.createElement("span");
    badge.className = "capability-badge";
    badge.dataset.status = item.status;
    badge.textContent = item.statusText;
    row.append(name, badge, meta);
    root.append(row);
  }
}

function renderLife(data) {
  const status = $("lifeStatus");
  const meters = $("lifeMeters");
  if (!status || !meters) return;
  const current = data.experience && data.experience.current;
  const snapshot = data.lifeState || {};
  const activity = current?.activity || snapshot.activity || "quiet";
  const reason = snapshot.reason || (current?.status === "running" ? "正在活动" : "安静陪着你");
  status.textContent = `当前活动：${ROLE_LABELS[activity] || activity || "安静陪伴"} · ${reason}`;
  meters.textContent = "";
  for (const item of METER_KEYS) {
    if (!Number.isFinite(snapshot[item.key])) continue;
    const row = document.createElement("label");
    row.className = "meter";
    const text = document.createElement("span");
    text.textContent = `${item.label} ${Math.round(snapshot[item.key])}`;
    const bar = document.createElement("progress");
    bar.max = 100;
    bar.value = Math.max(0, Math.min(100, Math.round(snapshot[item.key])));
    row.append(text, bar);
    meters.append(row);
  }
  if (!meters.children.length) {
    meters.textContent = "状态数值由皮套自主生活模型维护，连接后会显示在设置页。";
  }
}

function renderExperience(data) {
  const list = $("experienceList");
  if (!list) return;
  list.textContent = "";
  const recent = (data.experience && data.experience.recent) || [];
  if (!recent.length) {
    const empty = document.createElement("li");
    empty.className = "action-empty";
    empty.textContent = "还没有记录到经历事实";
    list.append(empty);
    return;
  }
  for (const item of recent.slice().reverse()) {
    const row = document.createElement("li");
    const time = document.createElement("time");
    time.textContent = new Date(item.at).toLocaleString("zh-CN", { hour12: false });
    const text = document.createElement("span");
    text.textContent = item.text || item.type;
    row.append(time, text);
    list.append(row);
  }
}

function readNumber(id, min, max, fallback) {
  const value = Number($(id).value);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function collectSettings() {
  const defaults = state.data.defaults;
  const actions = (state.data && state.data.actions) || [];
  const known = new Set(actions.map((action) => String(action.id || action.name)));
  const featured = [...state.selected].filter((id) => known.has(id) || !actions.length);
  return {
    pack: $("pack").value || defaults.pack,
    scale: Math.round(readNumber("scale", 0.5, 1.5, defaults.scale) * 100) / 100,
    alwaysOnTop: $("alwaysOnTop").checked,
    touch: $("touch").checked,
    contextMenu: $("contextMenu").checked,
    idleWalk: $("idleWalk").checked,
    bubbleMaxChars: Math.round(readNumber("bubbleMaxChars", 200, 800, defaults.bubbleMaxChars)),
    dwellMultiplier: Math.round(readNumber("dwellMultiplier", 0.5, 2, defaults.dwellMultiplier) * 100) / 100,
    historyFirstPage: Math.round(readNumber("historyFirstPage", 1, 20, defaults.historyFirstPage)),
    featuredActions: featured,
    interactions: {
      hoverGreeting: $("hoverGreeting").checked,
      headPat: $("headPat").checked,
      windowPeek: $("windowPeek").disabled ? false : $("windowPeek").checked,
      speech: $("reactionSpeech").checked,
      cooldownScale: Math.round(readNumber("cooldownScale", 0.5, 2, defaults.interactions.cooldownScale) * 100) / 100,
    },
    life: {
      enabled: $("lifeEnabled").checked,
      quietMode: $("quietMode").checked,
      localModel: defaults.life.localModel,
      aiPlan: $("aiPlan").disabled ? false : $("aiPlan").checked,
    },
    lines: {
      hoverGreeting: (state.sceneDraft.hover_greeting || "").slice(0, 40),
      headPat: (state.sceneDraft.head_pat || "").slice(0, 40),
      windowPeek: (state.sceneDraft.window_peek || "").slice(0, 40),
    },
    actionMap: { ...state.pairing },
    electronMirror: ($("electronMirror").value || "").trim().slice(0, 200),
  };
}

async function exportDiagnostic() {
  const button = $("exportDiagnosticBtn");
  const status = $("diagnosticStatus");
  if (!button || !status) return;
  button.disabled = true;
  status.textContent = "正在生成脱敏诊断信息…";
  try {
    const data = await api("/plugins/dafeiyu/api/diagnostic");
    const blob = new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `dafeiyu-diagnostic-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    status.textContent = "已导出（已移除 token、完整路径与聊天正文）";
  } catch (error) {
    status.textContent = `导出失败：${error.message}`;
  } finally {
    button.disabled = false;
  }
}

async function loadState(showStatus) {
  try {
    const data = await api("/plugins/dafeiyu/api/state");
    state.data = data;
    fillForm(data);
    if (showStatus) setStatus("状态已刷新", "ok");
  } catch (error) {
    setStatus(`读取设置失败：${error.message}`, "error");
  }
}

async function save() {
  if (!state.data) return;
  const button = $("saveBtn");
  button.disabled = true;
  setStatus("保存中…");
  try {
    const result = await api("/plugins/dafeiyu/api/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings: collectSettings() }),
    });
    state.data = { ...state.data, settings: result.settings, about: result.about || state.data.about };
    fillForm(state.data);
    setStatus("已保存，皮套会立即生效", "ok");
  } catch (error) {
    setStatus(`保存失败：${error.message}`, "error");
  } finally {
    button.disabled = false;
  }
}

document.addEventListener("DOMContentLoaded", () => {
  for (const button of document.querySelectorAll("#tabs button")) {
    button.addEventListener("click", () => showTab(button.dataset.tab));
  }
  $("actionSearch").addEventListener("input", renderFeatured);
  $("settingsForm").addEventListener("submit", (event) => { event.preventDefault(); void save(); });
  $("resetBtn").addEventListener("click", () => {
    if (!state.data) return;
    fillForm({ ...state.data, settings: state.data.defaults });
    setStatus("已填入默认值，点「保存」生效");
  });
  $("refreshBtn").addEventListener("click", () => { void loadState(true); });
  $("launchPetBtn")?.addEventListener("click", () => { void controlDesktop("install"); });
  $("restartPetBtn")?.addEventListener("click", () => { void controlDesktop("restart"); });
  $("stopPetBtn")?.addEventListener("click", () => { void controlDesktop("stop"); });
  $("exportDiagnosticBtn")?.addEventListener("click", () => { void exportDiagnostic(); });
  showTab("appearance");
  void loadState(false);
  scheduleRuntimePoll();
});
