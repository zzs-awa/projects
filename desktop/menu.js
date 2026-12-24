/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 《完善与调整 v0.4》§2：右键精选动作菜单（独立可聚焦小窗）。只选动作，不带脑子。
"use strict";

function render(data) {
  const root = document.getElementById("menu");
  root.textContent = "";
  const items = Array.isArray(data?.items) ? data.items : [];
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "menu-empty";
    empty.textContent = data?.message || "还没有精选动作";
    root.append(empty);
    return;
  }
  for (const item of items) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "menu-item";
    button.setAttribute("role", "menuitem");
    button.dataset.actionId = item.id;
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = item.name || item.id;
    const category = document.createElement("span");
    category.className = "cat";
    category.textContent = item.category || "";
    button.append(name, category);
    button.addEventListener("click", () => window.petMenu.pick(item.id));
    root.append(button);
  }
}

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") window.petMenu.close();
});

document.addEventListener("DOMContentLoaded", () => {
  window.petMenu.onData(render);
});
