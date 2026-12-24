/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 《完善与调整 v0.4》§1.1：按动作帧预烘焙 1 位/像素 alpha 位图；轮询时只查单点。
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PetMask = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const ALPHA_THRESHOLD = 16;

  /** RGBA 像素 → 1 位/像素位图（Uint8Array）。 */
  function packAlphaMask(rgba, width, height, threshold) {
    const limit = typeof threshold === "number" ? threshold : ALPHA_THRESHOLD;
    const bits = new Uint8Array(Math.ceil((width * height) / 8));
    const count = width * height;
    for (let i = 0; i < count; i++) {
      if (rgba[i * 4 + 3] > limit) bits[i >> 3] |= 1 << (i & 7);
    }
    return bits;
  }

  function maskBitAt(bits, width, height, px, py) {
    if (!bits || px < 0 || py < 0 || px >= width || py >= height) return false;
    const index = py * width + px;
    return ((bits[index >> 3] >> (index & 7)) & 1) === 1;
  }

  /**
   * 屏幕坐标 → mask 坐标：把屏幕坐标换算回帧像素坐标，只查一个点。
   * rect: { x, y, width, height } 立绘在屏幕上的矩形（当前缩放后）。
   */
  function hitSpriteMask(mask, rect, pointX, pointY) {
    if (!mask || !mask.bits || !rect || !rect.width || !rect.height) return false;
    if (pointX < rect.x || pointY < rect.y || pointX >= rect.x + rect.width || pointY >= rect.y + rect.height) return false;
    const px = Math.floor(((pointX - rect.x) * mask.width) / rect.width);
    const py = Math.floor(((pointY - rect.y) * mask.height) / rect.height);
    return maskBitAt(mask.bits, mask.width, mask.height, px, py);
  }

  return { ALPHA_THRESHOLD, packAlphaMask, maskBitAt, hitSpriteMask };
});
