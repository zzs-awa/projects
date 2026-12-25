/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.13.0 P0-5 / P3-2：桌面与文件能力声明表与门控（纯逻辑，零副作用）。
// 宿主沙箱开关是唯一授权源；皮套只接受 host.capabilities，不读任何本地沙箱文件。
// 本版本所有能力体均未实现：未授权返回 not_authorized，已授权返回 not_implemented。
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PetCapabilities = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const CAPABILITY_LIST = [
    { id: "window.geometry", label: "窗口边缘偶遇（只读前台窗口矩形）", risk: "readonly-meta", permission: "桌面几何只读", implemented: false },
    { id: "pet.drop.meta", label: "拖放文件元信息（仅名称与大小，不含路径）", risk: "readonly-meta", permission: "拖放元信息", implemented: false },
    { id: "desktop.watch.meta", label: "桌面新文件观察（仅名称、大小、修改时间）", risk: "readonly-meta", permission: "桌面目录只读元数据", implemented: false },
    { id: "game.mode", label: "游戏模式（贴边隐藏、探头、揪出来）", risk: "desktop-ui", permission: "桌面 UI 扩展", implemented: false },
    { id: "desktop.tidy.push", label: "图标推回左侧（预览落点 + 确认）", risk: "desktop-write", permission: "桌面布局写", implemented: false },
    { id: "desktop.tidy.classify", label: "按类型整理桌面图标", risk: "desktop-write", permission: "桌面布局写", implemented: false },
    { id: "desktop.prank", label: "坏心眼整理（进回收站 + 撤销）", risk: "destructive", permission: "回收站写 + 撤销记录", implemented: false },
    { id: "file.archive", label: "文件自动归档 / 移动原件", risk: "destructive", permission: "文件系统写", implemented: false },
  ];
  const CAPABILITIES = Object.freeze(Object.fromEntries(CAPABILITY_LIST.map((item) => [item.id, Object.freeze(item)])));
  const KNOWN_IDS = new Set(CAPABILITY_LIST.map((item) => item.id));
  const RISK_LABELS = Object.freeze({
    "readonly-meta": "只读元信息",
    "desktop-ui": "桌面 UI 扩展",
    "desktop-write": "桌面写",
    destructive: "破坏性写",
  });

  function normalizeGranted(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      if (typeof item !== "string" || !KNOWN_IDS.has(item) || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
    }
    return out.sort();
  }

  function isCapabilityGranted(id, granted) {
    return typeof id === "string" && KNOWN_IDS.has(id) && normalizeGranted(granted).includes(id);
  }

  function checkCapability(id, granted) {
    if (!isCapabilityGranted(id, granted)) return { ok: false, code: "not_authorized" };
    if (!CAPABILITIES[id].implemented) return { ok: false, code: "not_implemented" };
    return { ok: true, code: "enabled" };
  }

  /** 统一调用入口：当前版本不执行任何能力体，只返回门控结果。 */
  function invokeCapability(id, args, granted) {
    const check = checkCapability(id, granted);
    return { ok: false, code: check.code, id: typeof id === "string" ? id : "" };
  }

  function createGate(granted) {
    let current = normalizeGranted(granted);
    return {
      get granted() { return current.slice(); },
      setGranted(next) { current = normalizeGranted(next); },
      isGranted: (id) => isCapabilityGranted(id, current),
      check: (id) => checkCapability(id, current),
      invoke: (id, args) => invokeCapability(id, args, current),
      status: (id) => checkCapability(id, current).code,
      list() {
        return CAPABILITY_LIST.map((item) => ({
          ...item,
          status: checkCapability(item.id, current).code,
          statusText: checkCapability(item.id, current).code === "not_authorized"
            ? "等待沙箱授权"
            : checkCapability(item.id, current).code === "not_implemented"
              ? "已授权·待实现"
              : "已启用",
        }));
      },
    };
  }

  return {
    CAPABILITY_LIST,
    CAPABILITIES,
    RISK_LABELS,
    normalizeGranted,
    isCapabilityGranted,
    checkCapability,
    invokeCapability,
    createGate,
  };
});
