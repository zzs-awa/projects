/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 鲸语· 桌宠设置页：四个页签，读 /api/state，保存 POST /api/settings。
"use strict";

const $ = (id) => document.getElementById(id);
const state = { data: null, selected: new Set(), tab: "appearance" };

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
  state.selected = new Set((s.featuredActions || []).map((id) => String(id)));
  renderFeatured();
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
    $("aboutConn").textContent = data.about?.connected ? "已连接皮套" : "未连接";
    $("aboutPort").textContent = data.about?.port ? String(data.about.port) : "未监听";
    renderElectronStatus(data.about || {});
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
    setStatus(action === "restart" ? "已请求重启皮套" : "已请求安装/启动桌面端", "ok");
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
  };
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
  showTab("appearance");
  void loadState(false);
  scheduleRuntimePoll();
});
