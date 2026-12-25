/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.13.0 P0-1 / P0-5：TaskGuard 与能力门控纯逻辑单测。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { PRIORITY, createTaskGuard } = require("../lib/task-guard.js");
const { CAPABILITY_LIST, createGate } = require("../lib/capabilities.js");

test("TaskGuard 优先级占用：低优先级不能抢占，高优先级抢占并回调撤销", () => {
  const revoked = [];
  let idleCount = 0;
  const guard = createTaskGuard({ onRevoke: (id) => revoked.push(id), onIdle: () => idleCount++ });
  assert.equal(guard.can(PRIORITY.ambient), true);
  assert.equal(guard.acquire("walk", PRIORITY.idleWalk), true);
  assert.equal(guard.can(PRIORITY.ambient), false);
  assert.equal(guard.acquire("reaction", PRIORITY.reaction), true); // 反应可抢占溜达
  assert.deepEqual(revoked, ["walk"]);
  assert.equal(guard.acquire("ambient", PRIORITY.ambient), false);
  assert.equal(guard.acquire("final", PRIORITY.final), true); // 最终回答抢占轻互动
  assert.deepEqual(revoked, ["walk", "reaction"]);
  assert.equal(guard.acquire("dialog", PRIORITY.user), true); // 用户态抢占一切
  assert.deepEqual(revoked, ["walk", "reaction", "final"]);
  assert.equal(guard.release("dialog"), true);
  assert.equal(idleCount, 1);
  assert.equal(guard.busy, false);
});

test("TaskGuard 同优先级互斥、释放空档恢复待机、releaseAll 全撤销", () => {
  let idleCount = 0;
  const guard = createTaskGuard({ onIdle: () => idleCount++ });
  assert.equal(guard.acquire("a", PRIORITY.reaction), true);
  assert.equal(guard.acquire("b", PRIORITY.reaction), false);
  assert.equal(guard.acquire("c", PRIORITY.action), false);
  assert.equal(guard.release("b"), false);
  assert.equal(guard.release("a"), true);
  assert.equal(idleCount, 1);
  assert.equal(guard.acquire("d", PRIORITY.user), true);
  assert.equal(guard.releaseAll("sandbox_revoked"), 1);
  assert.equal(idleCount, 2);
  assert.equal(guard.size, 0);
});

test("能力门控：默认禁用、未知 id 丢弃、授权切换即时生效且零副作用", () => {
  const gate = createGate([]);
  assert.equal(gate.list().length, CAPABILITY_LIST.length);
  for (const item of gate.list()) {
    assert.equal(item.status, "not_authorized");
    assert.equal(item.statusText, "等待沙箱授权");
    assert.equal(gate.invoke(item.id, { name: "secret.txt" }).code, "not_authorized");
  }
  gate.setGranted(["window.geometry", "invalid.id"]);
  assert.deepEqual(gate.granted, ["window.geometry"]);
  assert.equal(gate.status("window.geometry"), "not_implemented");
  assert.equal(gate.invoke("window.geometry").code, "not_implemented");
  assert.equal(gate.status("file.archive"), "not_authorized");
  gate.setGranted([]);
  assert.equal(gate.status("window.geometry"), "not_authorized");
});
