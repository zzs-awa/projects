/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 《完善与调整 v0.4》§3.2：窗口只包立绘/气泡/对话框；方向择优（下→上→右→左）；
// 空间不足时整体平移窗口，立绘屏幕坐标不变（只改它在窗口内的偏移）。
"use strict";

const PAD = 8;
const GAP = 8;
const DIALOG_GAP = 10;
const BASE_SPRITE_W = 460;
const BASE_SPRITE_H = 259;
const BUBBLE_MAX_W = 420;
const DIALOG_MIN_W = 420;
const DIALOG_MIN_H = 260;
const DIALOG_DEFAULT_W = 420;
const DIALOG_DEFAULT_H = 260;
// 拖出桌面后贴边探头：左右边只露一侧（宽度 45%），下边只露上半身（高度 56%），其余留在屏幕外。
const PEEK_HEAD_RATIO = 0.56;
const PEEK_SIDE_RATIO = 0.45;
// 拖出超过立绘对应轴 30% 才进入探头；只探出一点则收回桌面。
const PEEK_DROP_THRESHOLD = 0.3;
// 「侧身探头」精灵图（640 宽帧）内人物背线（双手扶边一侧）距帧左缘的像素比例：194 / 640。
// 帧左部留有透明空白，对齐桌面边缘时必须按人物背线而不是帧边缘计算。
const PEEK_BACK_RATIO = 194 / 640;
// 同一精灵图内人物最外侧（头发/脸尖）距帧左缘的比例：445 / 640，用于气泡对准头部中心。
const PEEK_FRONT_RATIO = 445 / 640;

function clamp(value, min, max) {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

function spriteSize(scale) {
  const s = typeof scale === "number" && Number.isFinite(scale) && scale > 0 ? scale : 1;
  return { width: Math.round(BASE_SPRITE_W * s), height: Math.round(BASE_SPRITE_H * s) };
}

function overlapArea(a, b) {
  if (!a || !b) return 0;
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

function normalizeWorkArea(area) {
  return {
    x: Math.round(Number(area?.x) || 0),
    y: Math.round(Number(area?.y) || 0),
    width: Math.max(1, Math.round(Number(area?.width) || 1)),
    height: Math.max(1, Math.round(Number(area?.height) || 1)),
  };
}

/**
 * @param {object} input
 * @param {{x:number,y:number}} input.anchor 立绘左上角的屏幕坐标（立绘屏幕位置保持不变）
 * @param {{x:number,y:number,width:number,height:number}} input.workArea 目标屏工作区
 * @param {number} input.scale 缩放
 * @param {{w:number,h:number}|null} [input.bubble] 展开态气泡尺寸（对话框关闭时）
 * @param {{w:number,h:number}|null} [input.summary] 折叠单行摘要尺寸（对话框打开时）
 * @param {{w:number,h:number}|null} [input.dialog] 对话框尺寸（打开时）
 * @param {{x:number,y:number}|null} [input.dialogPin] 用户手动钉住的对话框左上角（屏幕坐标）：有就不再按立绘中心选向，只夹回工作区
 * @param {boolean} [input.free] 拖动中：立绘与窗口不夹回工作区，允许拖出桌面
 */
function computeLayout(input) {
  const workArea = normalizeWorkArea(input.workArea);
  const waRight = workArea.x + workArea.width;
  const waBottom = workArea.y + workArea.height;
  const size = spriteSize(input.scale);
  const sw = size.width;
  const sh = size.height;
  const free = input.free === true;

  // 立绘屏幕坐标不变是布局的锚点；非拖动时夹在工作区内，拖动时允许出屏。
  const ax = free
    ? Math.round(Number(input.anchor?.x) || 0)
    : clamp(Math.round(Number(input.anchor?.x) || 0), workArea.x, Math.max(workArea.x, waRight - sw));
  const ay = free
    ? Math.round(Number(input.anchor?.y) || 0)
    : clamp(Math.round(Number(input.anchor?.y) || 0), workArea.y, Math.max(workArea.y, waBottom - sh));
  const spriteScreen = { x: ax, y: ay, width: sw, height: sh };
  const parts = [spriteScreen];
  let dialogRect = null;
  let bubbleRect = null;
  let summaryRect = null;
  let direction = null;

  if (input.dialog) {
    const dw = Math.min(
      Math.max(Math.round(Number(input.dialog.w) || DIALOG_DEFAULT_W), DIALOG_MIN_W),
      workArea.width,
    );
    const dh = Math.min(
      Math.max(Math.round(Number(input.dialog.h) || DIALOG_DEFAULT_H), DIALOG_MIN_H),
      workArea.height,
    );
    const pin = input.dialogPin;
    const pinX = pin && typeof pin === "object" ? Number(pin.x) : NaN;
    const pinY = pin && typeof pin === "object" ? Number(pin.y) : NaN;
    if (Number.isFinite(pinX) && Number.isFinite(pinY)) {
      // 手动钉住的对话框（拖标题栏或拉右下角）：左上角固定，只夹回工作区；
      // 不按立绘中心重新居中，也不切换方位——尺寸怎么变，指针压住的那个角都跟着走。
      dialogRect = {
        x: clamp(Math.round(pinX), workArea.x, Math.max(workArea.x, waRight - dw)),
        y: clamp(Math.round(pinY), workArea.y, Math.max(workArea.y, waBottom - dh)),
        width: dw,
        height: dh,
      };
      direction = "pinned";
    } else {
    const centerX = () => clamp(Math.round(spriteScreen.x + sw / 2 - dw / 2), workArea.x, Math.max(workArea.x, waRight - dw));
    const centerY = () => clamp(Math.round(spriteScreen.y + sh / 2 - dh / 2), workArea.y, Math.max(workArea.y, waBottom - dh));
    const tryDir = (dir) => {
      if (dir === "down") return { dir, x: centerX(), y: spriteScreen.y + sh + DIALOG_GAP, fits: spriteScreen.y + sh + DIALOG_GAP + dh <= waBottom };
      if (dir === "up") return { dir, x: centerX(), y: spriteScreen.y - DIALOG_GAP - dh, fits: spriteScreen.y - DIALOG_GAP - dh >= workArea.y };
      if (dir === "right") return { dir, x: spriteScreen.x + sw + DIALOG_GAP, y: centerY(), fits: spriteScreen.x + sw + DIALOG_GAP + dw <= waRight };
      return { dir, x: spriteScreen.x - DIALOG_GAP - dw, y: centerY(), fits: spriteScreen.x - DIALOG_GAP - dw >= workArea.x };
    };
    const order = ["down", "up", "right", "left"];
    for (const dir of order) {
      const candidate = tryDir(dir);
      if (candidate.fits) {
        dialogRect = { x: candidate.x, y: candidate.y, width: dw, height: dh };
        direction = dir;
        break;
      }
    }
    if (!dialogRect) {
      // 空间不足：整体平移窗口（对话框在工作区内夹回），立绘屏幕坐标不变，优先少遮立绘。
      let best = null;
      for (const dir of order) {
        const candidate = tryDir(dir);
        const rect = {
          x: clamp(candidate.x, workArea.x, Math.max(workArea.x, waRight - dw)),
          y: clamp(candidate.y, workArea.y, Math.max(workArea.y, waBottom - dh)),
          width: dw,
          height: dh,
        };
        const score = overlapArea(rect, spriteScreen) * 1000 + order.indexOf(dir);
        if (!best || score < best.score) best = { rect, dir, score };
      }
      dialogRect = best.rect;
      direction = best.dir;
    }
    }
    parts.push(dialogRect);

    if (input.summary) {
      const w = Math.min(Math.max(Math.round(input.summary.w) || 120, 80), Math.max(80, workArea.width));
      const h = Math.max(1, Math.round(input.summary.h));
      const above = {
        x: clamp(Math.round(spriteScreen.x + sw / 2 - w / 2), workArea.x, Math.max(workArea.x, waRight - w)),
        y: spriteScreen.y - GAP - h,
        width: w,
        height: h,
      };
      const below = { x: above.x, y: spriteScreen.y + sh + GAP, width: w, height: h };
      const fitsAbove = above.y >= workArea.y;
      const fitsBelow = below.y + h <= waBottom;
      const clearOfDialog = (rect) => overlapArea(rect, dialogRect) === 0;
      if (fitsAbove && clearOfDialog(above)) summaryRect = above;
      else if (fitsBelow && clearOfDialog(below)) summaryRect = below;
      else if (fitsAbove) summaryRect = above;
      else if (fitsBelow) summaryRect = below;
      else {
        above.y = clamp(above.y, workArea.y, Math.max(workArea.y, waBottom - h));
        summaryRect = above;
      }
      parts.push(summaryRect);
    }
  } else if (input.bubble) {
    const w = Math.min(Math.max(Math.round(input.bubble.w) || 120, 80), Math.max(80, workArea.width));
    const h = Math.max(1, Math.round(input.bubble.h));
    const bx = clamp(Math.round(spriteScreen.x + sw / 2 - w / 2), workArea.x, Math.max(workArea.x, waRight - w));
    let by = spriteScreen.y - GAP - h;
    if (by < workArea.y) {
      const below = spriteScreen.y + sh + GAP;
      if (below + h <= waBottom) by = below;
      else by = clamp(by, workArea.y, Math.max(workArea.y, waBottom - h));
    }
    bubbleRect = { x: bx, y: by, width: w, height: h };
    parts.push(bubbleRect);
  }

  const minX = Math.min(...parts.map((part) => part.x)) - PAD;
  const minY = Math.min(...parts.map((part) => part.y)) - PAD;
  const maxX = Math.max(...parts.map((part) => part.x + part.width)) + PAD;
  const maxY = Math.max(...parts.map((part) => part.y + part.height)) + PAD;
  let win;
  if (free) {
    // 拖动中窗口跟着立绘走，允许超出工作区（甚至部分出屏）。
    win = { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
  } else {
    const wx = Math.max(workArea.x, Math.min(minX, waRight - 1));
    const wy = Math.max(workArea.y, Math.min(minY, waBottom - 1));
    const wRight = Math.min(waRight, Math.max(maxX, wx + 1));
    const wBottom = Math.min(waBottom, Math.max(maxY, wy + 1));
    win = { x: wx, y: wy, width: wRight - wx, height: wBottom - wy };
  }
  const relative = (rect) => rect
    ? { x: rect.x - win.x, y: rect.y - win.y, width: rect.width, height: rect.height }
    : null;

  return {
    anchor: { x: ax, y: ay },
    window: win,
    sprite: relative(spriteScreen),
    bubble: relative(bubbleRect),
    summary: relative(summaryRect),
    dialog: relative(dialogRect),
    direction,
    peek: null,
  };
}

function intersectRect(a, b) {
  if (!a || !b) return null;
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y };
}

/**
 * 贴边探头布局（侧身探头）：不旋转立绘，只把立绘推到屏幕外，留下靠屏幕内侧的一截——
 * 左右边留一侧（头部侧露），下边留上半身（头探出来），窗口只包可见部分和气泡。
 * @param {object} input
 * @param {"left"|"right"|"bottom"} input.side 贴在哪条边
 * @param {number} input.along 贴边方向的中心坐标（左右边为 y，下边为 x）
 * @param {{x:number,y:number,width:number,height:number}} input.workArea 目标屏工作区
 * @param {number} input.scale 缩放
 * @param {{w:number,h:number}|null} [input.bubble] 气泡尺寸
 * @param {boolean} [input.peekAction] 动作包有专用「侧身探头」动作：左右边整帧贴边显示（右侧镜像），不再裁切
 */
function computePeekLayout(input) {
  const workArea = normalizeWorkArea(input.workArea);
  const waRight = workArea.x + workArea.width;
  const waBottom = workArea.y + workArea.height;
  const size = spriteSize(input.scale);
  const sw = size.width;
  const sh = size.height;
  const side = input.side === "left" || input.side === "bottom" ? input.side : "right";
  const along = Number.isFinite(Number(input.along)) ? Math.round(Number(input.along)) : 0;
  const useAction = input.peekAction === true && (side === "left" || side === "right");
  let element;
  if (side === "right" || side === "left") {
    const y = clamp(Math.round(along - sh / 2), workArea.y, Math.max(workArea.y, waBottom - sh));
    if (useAction) {
      // 专用「侧身探头」素材在 640 宽帧内左侧留有透明边，人物背线在 194/640 处。
      // 左边（不镜像）：让背线对准 workArea.x，即 element.x + lxBack = workArea.x。
      // 右边（绕中心 scaleX(-1) 镜像）：背线映射到元素内 (sw - lxBack) 处，
      // 令其对准 waRight，即 element.x + sw - lxBack = waRight。
      // 人物大小随 sw（即 settings.scale）等比缩放，两边都恰好贴住桌面边缘。
      const lxBack = PEEK_BACK_RATIO * sw;
      element = {
        x: side === "right"
          ? Math.round(waRight - (sw - lxBack))
          : Math.round(workArea.x - lxBack),
        y,
        width: sw,
        height: sh,
      };
    } else {
      const depth = Math.max(1, Math.min(sw, Math.round(sw * PEEK_SIDE_RATIO)));
      element = {
        x: side === "right" ? waRight - depth : workArea.x - (sw - depth),
        y,
        width: sw,
        height: sh,
      };
    }
  } else {
    const depth = Math.max(1, Math.min(sh, Math.round(sh * PEEK_HEAD_RATIO)));
    const x = clamp(Math.round(along - sw / 2), workArea.x, Math.max(workArea.x, waRight - sw));
    element = { x, y: waBottom - depth, width: sw, height: sh };
  }
  const visible = intersectRect(element, workArea) || {
    x: clamp(element.x, workArea.x, Math.max(workArea.x, waRight - 1)),
    y: clamp(element.y, workArea.y, Math.max(workArea.y, waBottom - 1)),
    width: 1, height: 1,
  };
  let bubbleRect = null;
  if (input.bubble) {
    const w = Math.min(Math.max(Math.round(Number(input.bubble.w) || 120), 80), Math.max(80, workArea.width));
    const h = Math.max(1, Math.round(input.bubble.h));
    // 专用动作模式下气泡对准探出头部的中心（而不是含透明边在内的整个可见框中心）。
    const headCenterX = useAction
      ? (side === "right"
        ? waRight - ((PEEK_FRONT_RATIO - PEEK_BACK_RATIO) * sw) / 2
        : workArea.x + ((PEEK_FRONT_RATIO - PEEK_BACK_RATIO) * sw) / 2)
      : visible.x + visible.width / 2;
    const bx = clamp(Math.round(headCenterX - w / 2), workArea.x, Math.max(workArea.x, waRight - w));
    let by = visible.y - GAP - h;
    if (by < workArea.y) {
      const below = visible.y + visible.height + GAP;
      if (below + h <= waBottom) by = below;
      else by = clamp(by, workArea.y, Math.max(workArea.y, waBottom - h));
    }
    bubbleRect = { x: bx, y: by, width: w, height: h };
  }
  const parts = [visible];
  if (bubbleRect) parts.push(bubbleRect);
  const minX = Math.min(...parts.map((part) => part.x)) - PAD;
  const minY = Math.min(...parts.map((part) => part.y)) - PAD;
  const maxX = Math.max(...parts.map((part) => part.x + part.width)) + PAD;
  const maxY = Math.max(...parts.map((part) => part.y + part.height)) + PAD;
  const wx = Math.max(workArea.x, Math.min(minX, waRight - 1));
  const wy = Math.max(workArea.y, Math.min(minY, waBottom - 1));
  const wRight = Math.min(waRight, Math.max(maxX, wx + 1));
  const wBottom = Math.min(waBottom, Math.max(maxY, wy + 1));
  const win = { x: wx, y: wy, width: wRight - wx, height: wBottom - wy };
  const relative = (rect) => rect
    ? { x: rect.x - win.x, y: rect.y - win.y, width: rect.width, height: rect.height }
    : null;

  return {
    anchor: { x: element.x, y: element.y },
    window: win,
    sprite: relative(element),
    bubble: relative(bubbleRect),
    summary: null,
    dialog: null,
    direction: null,
    peek: { side, visible, mode: useAction ? "action" : "clip", mirror: useAction && side === "right" },
  };
}

function workAreaUnion(displays) {
  const areas = (displays || []).map((item) => normalizeWorkArea(item && item.workArea));
  if (!areas.length) return null;
  const x = Math.min(...areas.map((area) => area.x));
  const y = Math.min(...areas.map((area) => area.y));
  const right = Math.max(...areas.map((area) => area.x + area.width));
  const bottom = Math.max(...areas.map((area) => area.y + area.height));
  return { x, y, width: right - x, height: bottom - y };
}

/**
 * 对话框尺寸上限：必须与 computeLayout 内 dw/dh 的夹取完全一致，
 * 否则 renderer 的 dialogW/H、主进程 dialogSize、computeLayout 结果三者会越拉越偏。
 * @param {{x:number,y:number,width:number,height:number}|null} area 目标屏工作区
 */
function dialogMaxSize(area) {
  const a = area ? normalizeWorkArea(area) : null;
  // 返回工作区宽高本身；最小尺寸由调用方先 Math.max(MIN_W, w) 再 Math.min(..., max.w)，
  // 与 computeLayout 的 dw/dh 夹取顺序完全一致（工作区比最小尺寸还小时也一致）。
  return {
    w: a ? a.width : Number.MAX_SAFE_INTEGER,
    h: a ? a.height : Number.MAX_SAFE_INTEGER,
  };
}

/**
 * 把手动 pin 夹到指定屏工作区（含右/下边界）：异常大的数值别原样传给 getDisplayNearestPoint，
 * 且与 computeLayout 使用同一份 workArea，避免尺寸按 A 屏夹、位置按 B 屏夹。
 * @param {{x:number,y:number}|null} pin
 * @param {{x:number,y:number,width:number,height:number}|null} area
 * @returns {{x:number,y:number}|null} 非法 pin 或取不到工作区时返回 null
 */
function clampPinToWorkArea(pin, area) {
  const a = area ? normalizeWorkArea(area) : null;
  if (!a || !pin || typeof pin !== "object") return null;
  const x = Number(pin.x);
  const y = Number(pin.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    x: clamp(Math.round(x), a.x, a.x + a.width),
    y: clamp(Math.round(y), a.y, a.y + a.height),
  };
}

/**
 * 拖动松手后的落点判定：
 * - 立绘完全在桌面（所有屏幕工作区并集）内 → inside（夹回桌面）；
 * - 只探出一点（不足 30%）→ inside 夹回；
 * - 探出超过阈值 → peek，贴最近那条边，取离立绘最近的屏幕。
 */
function classifyDrop(rect, displays) {
  const union = workAreaUnion(displays);
  const safeRect = {
    x: Number(rect && rect.x) || 0,
    y: Number(rect && rect.y) || 0,
    width: Math.max(1, Number(rect && rect.width) || 1),
    height: Math.max(1, Number(rect && rect.height) || 1),
  };
  if (!union) {
    return { type: "inside", x: Math.round(safeRect.x), y: Math.round(safeRect.y) };
  }
  const right = safeRect.x + safeRect.width;
  const bottom = safeRect.y + safeRect.height;
  // 只做侧身探头：左、右、下三条边；向上拖出直接夹回桌面。
  const overflow = {
    left: union.x - safeRect.x,
    right: right - (union.x + union.width),
    bottom: bottom - (union.y + union.height),
  };
  let side = "left";
  for (const key of ["right", "bottom"]) {
    if (overflow[key] > overflow[side]) side = key;
  }
  const horizontal = side === "left" || side === "right";
  const limit = (horizontal ? safeRect.width : safeRect.height) * PEEK_DROP_THRESHOLD;
  if (overflow[side] < limit) {
    return {
      type: "inside",
      x: Math.round(clamp(safeRect.x, union.x, Math.max(union.x, union.x + union.width - safeRect.width))),
      y: Math.round(clamp(safeRect.y, union.y, Math.max(union.y, union.y + union.height - safeRect.height))),
    };
  }
  const center = { x: safeRect.x + safeRect.width / 2, y: safeRect.y + safeRect.height / 2 };
  let best = null;
  for (const item of displays || []) {
    const wa = normalizeWorkArea(item && item.workArea);
    const px = clamp(center.x, wa.x, wa.x + wa.width);
    const py = clamp(center.y, wa.y, wa.y + wa.height);
    const dist = Math.hypot(center.x - px, center.y - py);
    if (!best || dist < best.dist) best = { display: item, dist };
  }
  if (!best) {
    return { type: "inside", x: Math.round(safeRect.x), y: Math.round(safeRect.y) };
  }
  return {
    type: "peek",
    side,
    along: Math.round(horizontal ? center.y : center.x),
    displayId: String(best.display.id),
  };
}

module.exports = {
  PAD, GAP, DIALOG_GAP, BASE_SPRITE_W, BASE_SPRITE_H, BUBBLE_MAX_W,
  DIALOG_MIN_W, DIALOG_MIN_H, DIALOG_DEFAULT_W, DIALOG_DEFAULT_H,
  PEEK_HEAD_RATIO, PEEK_SIDE_RATIO, PEEK_DROP_THRESHOLD, PEEK_BACK_RATIO, PEEK_FRONT_RATIO,
  clamp, spriteSize, overlapArea, computeLayout, computePeekLayout, workAreaUnion, classifyDrop,
  dialogMaxSize, clampPinToWorkArea,
};
