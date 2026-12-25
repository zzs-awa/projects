# 开发用：按固定间隔截取桌面右下角（皮套窗口所在区域），用于核对真实气泡。
# 不参与运行时代码；输出到 dafeiyu-desktop/.artifacts/pet-capture/。
import ctypes
import os
import sys
import time
from ctypes import wintypes
from PIL import ImageGrab

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass

out = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".artifacts", "pet-capture")
os.makedirs(out, exist_ok=True)
for name in os.listdir(out):
    if name.startswith("frame-") and name.endswith(".png"):
        os.remove(os.path.join(out, name))

user32 = ctypes.windll.user32
hwnd = user32.FindWindowW(None, "大飞鱼")
rect = wintypes.RECT()
if hwnd and user32.GetWindowRect(hwnd, ctypes.byref(rect)):
    box = (rect.left, rect.top, rect.right, rect.bottom)
else:
    box = (1760, 700, 2560, 1600)
print("capture", box, flush=True)
seconds = float(sys.argv[1]) if len(sys.argv) > 1 else 35.0
interval = 0.35
end = time.time() + seconds
index = 0
while time.time() < end:
    image = ImageGrab.grab(bbox=box)
    image.save(os.path.join(out, f"frame-{index:03d}.png"))
    index += 1
    time.sleep(interval)
print("frames", index, flush=True)
