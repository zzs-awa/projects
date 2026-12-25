/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 方案 v0.13.0 P0-1：全局任务占用与优先级仲裁（纯逻辑，可单测）。
// 优先级：drag/dialog(用户) > final 气泡 > reaction/action > idleWalk > ambient。
// 占用期间不触发自主活动、不打断正在播的角色动作；播放回执照常上报；
// 高优先级可抢占低优先级（例如最终回答抢占轻互动气泡），最后一个令牌释放后恢复待机。
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PetTaskGuard = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const PRIORITY = Object.freeze({
    user: 100,
    final: 80,
    reaction: 60,
    action: 50,
    idleWalk: 30,
    ambient: 10,
  });

  function createTaskGuard(options) {
    const opts = options || {};
    const onRevoke = typeof opts.onRevoke === "function" ? opts.onRevoke : () => {};
    const onIdle = typeof opts.onIdle === "function" ? opts.onIdle : () => {};
    const onChange = typeof opts.onChange === "function" ? opts.onChange : () => {};
    const tokens = new Map(); // id -> priority

    function highest() {
      let top = 0;
      for (const value of tokens.values()) if (value > top) top = value;
      return top;
    }

    function snapshot() {
      const ids = [...tokens.keys()];
      return {
        busy: tokens.size > 0,
        size: tokens.size,
        highest: highest(),
        ids,
        priorities: Object.fromEntries(tokens),
      };
    }

    function can(priority) {
      return tokens.size === 0 || priority > highest();
    }

    function acquire(id, priority) {
      if (typeof id !== "string" || !id || typeof priority !== "number" || !Object.values(PRIORITY).includes(priority)) return false;
      if (tokens.has(id)) {
        tokens.set(id, priority);
        onChange(snapshot());
        return true;
      }
      if (!can(priority)) return false;
      const revoked = [];
      for (const [other, otherPriority] of tokens) {
        if (otherPriority < priority) revoked.push(other);
      }
      for (const other of revoked) {
        tokens.delete(other);
        onRevoke(other, priority);
      }
      tokens.set(id, priority);
      onChange(snapshot());
      return true;
    }

    function release(id) {
      if (!tokens.delete(id)) return false;
      const snap = snapshot();
      onChange(snap);
      if (!snap.busy) onIdle();
      return true;
    }

    function releaseAll(reason) {
      if (!tokens.size) return 0;
      const ids = [...tokens.keys()];
      tokens.clear();
      const snap = snapshot();
      for (const id of ids) onRevoke(id, reason || "revoke_all");
      onChange(snap);
      onIdle();
      return ids.length;
    }

    return {
      PRIORITY,
      tokens,
      can,
      acquire,
      release,
      releaseAll,
      highest,
      snapshot,
      get busy() { return tokens.size > 0; },
      get size() { return tokens.size; },
    };
  }

  return { PRIORITY, createTaskGuard };
});
