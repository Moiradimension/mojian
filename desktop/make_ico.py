import os
import subprocess
import tempfile
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SVG_PATH = os.path.join(ROOT, "public", "icon.svg")
OUT_ICO = os.path.join(ROOT, "desktop", "mojian.ico")
EDGE_CANDIDATES = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
]
browser = next((p for p in EDGE_CANDIDATES if os.path.exists(p)), None)
if not browser:
    raise RuntimeError("Neither Edge nor Chrome found to rasterize icon.svg")

with tempfile.TemporaryDirectory() as tmp:
    html_path = os.path.join(tmp, "icon.html")
    png_path = os.path.join(tmp, "icon_512.png")
    svg_url = "file:///" + SVG_PATH.replace("\\", "/")
    with open(html_path, "w", encoding="utf-8") as f:
        f.write(
            f"""<!DOCTYPE html><html><body style="margin:0;padding:0;width:512px;height:512px;background:transparent;overflow:hidden;">
<img src="{svg_url}" width="512" height="512" style="display:block;" />
</body></html>"""
        )
    prof = os.path.join(tmp, "prof")
    os.makedirs(prof, exist_ok=True)
    subprocess.run(
        [
            browser,
            "--headless=new",
            "--disable-gpu",
            f"--user-data-dir={prof}",
            f"--screenshot={png_path}",
            "--window-size=512,512",
            "--default-background-color=00000000",
            "file:///" + html_path.replace("\\", "/"),
        ],
        check=True,
    )
    img = Image.open(png_path).convert("RGBA").resize((512, 512), Image.LANCZOS)
    # Apply subtle rounded-square alpha mask matching modern Windows 11 app icons
    mask = Image.new("L", (512, 512), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle([16, 16, 496, 496], radius=108, fill=255)
    out = Image.new("RGBA", (512, 512), (0, 0, 0, 0))
    out.paste(img, (0, 0), mask)
    sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
    out.save(OUT_ICO, format="ICO", sizes=sizes)
    print(f"WROTE {OUT_ICO} ({os.path.getsize(OUT_ICO)} bytes)")
