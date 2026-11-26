"""Generate crisp 16x16, 48x48, and 128x128 PNG icons for Kindle-to-Sheets Sync."""

import os
from PIL import Image, ImageDraw

OUT_DIR = os.path.join(os.path.dirname(__file__), "..", "extension", "icons")
os.makedirs(OUT_DIR, exist_ok=True)


def draw_icon(size: int) -> Image.Image:
    # Supersample at 4x for smooth anti-aliased edges
    scale = 4
    s = size * scale
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    # Background rounded square: deep Kindle-slate blue (#1E3A5F)
    pad = int(s * 0.06)
    radius = int(s * 0.22)
    draw.rounded_rectangle(
        [pad, pad, s - pad, s - pad],
        radius=radius,
        fill=(30, 58, 95, 255),
    )

    # Open book pages (warm ivory) on upper-left/center
    book_left = int(s * 0.20)
    book_top = int(s * 0.24)
    book_mid = int(s * 0.48)
    book_right = int(s * 0.76)
    book_bottom = int(s * 0.68)
    spine_gap = max(2, int(s * 0.025))
    page_r = max(2, int(s * 0.05))

    # Left page
    draw.rounded_rectangle(
        [book_left, book_top, book_mid - spine_gap, book_bottom],
        radius=page_r,
        fill=(248, 250, 252, 255),
    )
    # Right page
    draw.rounded_rectangle(
        [book_mid + spine_gap, book_top, book_right, book_bottom],
        radius=page_r,
        fill=(241, 245, 249, 255),
    )

    # Subtle text lines on left page (only at >= 48px so 16px stays crisp)
    if size >= 48:
        line_h = max(2, int(s * 0.028))
        for i in range(3):
            y = int(book_top + s * (0.09 + i * 0.09))
            draw.rounded_rectangle(
                [int(book_left + s * 0.05), y, int(book_mid - spine_gap - s * 0.05), y + line_h],
                radius=line_h // 2,
                fill=(148, 163, 184, 255),
            )

    # Google Sheets green badge in bottom-right corner (#16A34A)
    badge_size = int(s * 0.40)
    bx1 = s - pad - badge_size - int(s * 0.02)
    by1 = s - pad - badge_size - int(s * 0.02)
    bx2 = bx1 + badge_size
    by2 = by1 + badge_size

    # White halo around badge for separation
    halo = max(2, int(s * 0.035))
    draw.rounded_rectangle(
        [bx1 - halo, by1 - halo, bx2 + halo, by2 + halo],
        radius=int(badge_size * 0.26),
        fill=(30, 58, 95, 255),
    )
    draw.rounded_rectangle(
        [bx1, by1, bx2, by2],
        radius=int(badge_size * 0.22),
        fill=(22, 163, 74, 255),
    )

    # Spreadsheet grid cells inside green badge
    grid_pad = int(badge_size * 0.22)
    gx1, gy1 = bx1 + grid_pad, by1 + grid_pad
    gx2, gy2 = bx2 - grid_pad, by2 - grid_pad
    stroke = max(2, int(s * 0.028))
    draw.rectangle([gx1, gy1, gx2, gy2], outline=(255, 255, 255, 255), width=stroke)
    mid_x = (gx1 + gx2) // 2
    mid_y = (gy1 + gy2) // 2
    draw.line([(mid_x, gy1), (mid_x, gy2)], fill=(255, 255, 255, 255), width=stroke)
    draw.line([(gx1, mid_y), (gx2, mid_y)], fill=(255, 255, 255, 255), width=stroke)

    return img.resize((size, size), Image.Resampling.LANCZOS)


def main() -> None:
    for size in (16, 48, 128):
        out_path = os.path.join(OUT_DIR, f"icon-{size}.png")
        draw_icon(size).save(out_path, format="PNG")
        print(f"Generated {out_path} ({size}x{size})")


if __name__ == "__main__":
    main()
