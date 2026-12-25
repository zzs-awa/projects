/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld("pet", {
  getInitial: () => ipcRenderer.invoke("pet:initial"),
  loadAction: (actionId) => ipcRenderer.invoke("pet:load-action", actionId),
  getPack: () => ipcRenderer.invoke("pet:get-pack"),
  onSay: (callback) => subscribe("pet:say", callback),
  onReset: (callback) => subscribe("pet:reset", callback),
  onState: (callback) => subscribe("pet:state", callback),
  onAck: (callback) => subscribe("pet:ack", callback),
  onHistoryRes: (callback) => subscribe("pet:history-res", callback),
  onLayout: (callback) => subscribe("pet:layout", callback),
  onSettings: (callback) => subscribe("pet:settings", callback),
  onMenuClosed: (callback) => subscribe("pet:menu-closed", callback),
  onPlayAction: (callback) => subscribe("pet:play-action", callback),
  onWalkStart: (callback) => subscribe("pet:walk-start", callback),
  onWalkStop: (callback) => subscribe("pet:walk-stop", callback),
  onRebuild: (callback) => subscribe("pet:rebuild", callback),
  onCloseDialog: (callback) => subscribe("pet:close-dialog", callback),
  onGuard: (callback) => subscribe("pet:guard", callback),
  onGuardIdle: (callback) => subscribe("pet:guard-idle", callback),
  onGuardRevoke: (callback) => subscribe("pet:guard-revoke", callback),
  onCapabilities: (callback) => subscribe("pet:capabilities", callback),
  onReaction: (callback) => subscribe("pet:reaction", callback),
  onLifeActivity: (callback) => subscribe("pet:life-activity", callback),
  onPreview: (callback) => subscribe("pet:preview", callback),
  guardAcquire: (payload) => ipcRenderer.invoke("pet:guard-acquire", payload),
  guardRelease: (token) => ipcRenderer.send("pet:guard-release", token),
  bubbleDone: (payload) => ipcRenderer.send("pet:bubble-done", payload),
  actionDone: (payload) => ipcRenderer.send("pet:action-done", payload),
  pointerState: (payload) => ipcRenderer.send("pet:pointer-state", payload),
  event: (payload) => ipcRenderer.send("pet:event", payload),
  said: (message) => ipcRenderer.send("pet:said", message),
  sendUser: (payload) => ipcRenderer.send("pet:user", payload),
  touch: (payload) => ipcRenderer.send("pet:touch", payload),
  historyReq: (payload) => ipcRenderer.send("pet:history-req", payload),
  measure: (payload) => ipcRenderer.send("pet:measure", payload),
  spriteState: (payload) => ipcRenderer.send("pet:sprite-state", payload),
  dialogState: (payload) => ipcRenderer.send("pet:dialog-state", payload),
  dialogPin: (payload) => ipcRenderer.send("pet:dialog-pin", payload),
  dragStart: () => ipcRenderer.send("pet:drag-start"),
  dragEnd: () => ipcRenderer.send("pet:drag-end"),
  restorePeek: () => ipcRenderer.send("pet:peek-restore"),
  openMenu: () => ipcRenderer.send("pet:open-menu"),
  closeMenu: () => ipcRenderer.send("pet:close-menu"),
  log: (text) => ipcRenderer.send("pet:renderer-log", text),
});
