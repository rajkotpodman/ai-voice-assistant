use anyhow::{Context, Result};
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{RgbImage, RgbaImage};
use serde::{Deserialize, Serialize};
use std::io::Cursor;

pub const TARGET_WIDTH: u32 = 960;
pub const TARGET_HEIGHT: u32 = 540;
const TILE_COLS: u32 = 16;
const TILE_ROWS: u32 = 9;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DirtyRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CapturedFrame {
    pub width: u32,
    pub height: u32,
    pub jpeg_bytes: Vec<u8>,
    pub changed_regions: Vec<DirtyRect>,
    pub changed_ratio: f32,
}

#[derive(Debug, Clone)]
pub struct ScreenPerceptionConfig {
    pub target_width: u32,
    pub target_height: u32,
    pub jpeg_quality: u8,
    pub min_changed_ratio: f32,
    pub pixel_diff_threshold: u8,
}

impl Default for ScreenPerceptionConfig {
    fn default() -> Self {
        Self {
            target_width: TARGET_WIDTH,
            target_height: TARGET_HEIGHT,
            jpeg_quality: 75,
            min_changed_ratio: 0.005,
            pixel_diff_threshold: 14,
        }
    }
}

pub struct ScreenPerceptionEngine {
    config: ScreenPerceptionConfig,
    prev_rgb: Option<RgbImage>,
}

impl ScreenPerceptionEngine {
    pub fn new(config: ScreenPerceptionConfig) -> Self {
        Self {
            config,
            prev_rgb: None,
        }
    }

    /// Capture the current primary display, downscale to 960x540, and emit JPEG only if changed.
    pub fn capture_if_changed(&mut self) -> Result<Option<CapturedFrame>> {
        let raw_rgba = capture_primary_display_rgba()?;
        Ok(self.process_rgba_frame(&raw_rgba)?)
    }

    /// Downscale an RGBA frame to 960x540, run dirty-region diffing, and encode JPEG if changed.
    pub fn process_rgba_frame(&mut self, raw_rgba: &RgbaImage) -> Result<Option<CapturedFrame>> {
        let resized_rgba = image::imageops::resize(
            raw_rgba,
            self.config.target_width,
            self.config.target_height,
            FilterType::Triangle,
        );
        let rgb = RgbImage::from_fn(
            self.config.target_width,
            self.config.target_height,
            |x, y| {
                let p = resized_rgba.get_pixel(x, y);
                image::Rgb([p[0], p[1], p[2]])
            },
        );

        let (dirty_regions, changed_ratio) = match &self.prev_rgb {
            None => (
                vec![DirtyRect {
                    x: 0,
                    y: 0,
                    width: self.config.target_width,
                    height: self.config.target_height,
                }],
                1.0,
            ),
            Some(prev) => compute_dirty_regions(prev, &rgb, self.config.pixel_diff_threshold),
        };

        if changed_ratio < self.config.min_changed_ratio {
            return Ok(None);
        }

        let mut jpeg_buf = Cursor::new(Vec::new());
        let mut encoder = JpegEncoder::new_with_quality(&mut jpeg_buf, self.config.jpeg_quality);
        encoder
            .encode_image(&rgb)
            .context("Failed to encode 960x540 JPEG")?;

        self.prev_rgb = Some(rgb);

        Ok(Some(CapturedFrame {
            width: self.config.target_width,
            height: self.config.target_height,
            jpeg_bytes: jpeg_buf.into_inner(),
            changed_regions: dirty_regions,
            changed_ratio,
        }))
    }
}

/// Capture an on-demand screenshot resized to fit within `max_width x max_height` (preserving aspect ratio).
pub fn capture_screen_frame(
    max_width: u32,
    max_height: u32,
    jpeg_quality: u8,
) -> Result<CapturedFrame> {
    let raw_rgba = capture_primary_display_rgba()?;
    let cap_w = max_width.clamp(160, 1920);
    let cap_h = max_height.clamp(90, 1080);
    let quality = jpeg_quality.clamp(30, 92);

    let (src_w, src_h) = (raw_rgba.width(), raw_rgba.height());
    let (out_w, out_h) = if src_w <= cap_w && src_h <= cap_h {
        (src_w, src_h)
    } else {
        let scale = (cap_w as f32 / src_w as f32).min(cap_h as f32 / src_h as f32);
        (
            ((src_w as f32 * scale).round() as u32).max(1),
            ((src_h as f32 * scale).round() as u32).max(1),
        )
    };

    let resized_rgba = if out_w == src_w && out_h == src_h {
        raw_rgba
    } else {
        image::imageops::resize(&raw_rgba, out_w, out_h, FilterType::Triangle)
    };

    let rgb = RgbImage::from_fn(out_w, out_h, |x, y| {
        let p = resized_rgba.get_pixel(x, y);
        image::Rgb([p[0], p[1], p[2]])
    });

    let mut jpeg_buf = Cursor::new(Vec::new());
    let mut encoder = JpegEncoder::new_with_quality(&mut jpeg_buf, quality);
    encoder
        .encode_image(&rgb)
        .context("Failed to encode on-demand screenshot JPEG")?;

    Ok(CapturedFrame {
        width: out_w,
        height: out_h,
        jpeg_bytes: jpeg_buf.into_inner(),
        changed_regions: vec![DirtyRect {
            x: 0,
            y: 0,
            width: out_w,
            height: out_h,
        }],
        changed_ratio: 1.0,
    })
}

pub fn compute_dirty_regions(
    prev: &RgbImage,
    curr: &RgbImage,
    pixel_threshold: u8,
) -> (Vec<DirtyRect>, f32) {
    let w = curr.width();
    let h = curr.height();
    let tile_w = (w / TILE_COLS).max(1);
    let tile_h = (h / TILE_ROWS).max(1);
    let mut dirty = Vec::new();
    let mut changed_pixels: u64 = 0;
    let total_pixels = (w as u64) * (h as u64);

    for ty in 0..TILE_ROWS {
        for tx in 0..TILE_COLS {
            let x0 = tx * tile_w;
            let y0 = ty * tile_h;
            let x1 = if tx == TILE_COLS - 1 { w } else { (x0 + tile_w).min(w) };
            let y1 = if ty == TILE_ROWS - 1 { h } else { (y0 + tile_h).min(h) };
            let mut tile_changed: u64 = 0;

            for y in y0..y1 {
                for x in x0..x1 {
                    let a = prev.get_pixel(x, y);
                    let b = curr.get_pixel(x, y);
                    let diff = a[0].abs_diff(b[0])
                        .max(a[1].abs_diff(b[1]))
                        .max(a[2].abs_diff(b[2]));
                    if diff > pixel_threshold {
                        tile_changed += 1;
                    }
                }
            }

            if tile_changed > 0 {
                changed_pixels += tile_changed;
                dirty.push(DirtyRect {
                    x: x0,
                    y: y0,
                    width: x1 - x0,
                    height: y1 - y0,
                });
            }
        }
    }

    let ratio = if total_pixels == 0 {
        0.0
    } else {
        (changed_pixels as f32) / (total_pixels as f32)
    };
    (dirty, ratio)
}

#[cfg(windows)]
fn capture_primary_display_rgba() -> Result<RgbaImage> {
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        SRCCOPY,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};

    unsafe {
        let width = GetSystemMetrics(SM_CXSCREEN);
        let height = GetSystemMetrics(SM_CYSCREEN);
        if width <= 0 || height <= 0 {
            anyhow::bail!("Invalid screen dimensions: {width}x{height}");
        }

        let hdc_screen = GetDC(None);
        if hdc_screen.is_invalid() {
            anyhow::bail!("GetDC(None) failed");
        }
        let hdc_mem = CreateCompatibleDC(Some(hdc_screen));
        let hbm = CreateCompatibleBitmap(hdc_screen, width, height);
        let old_obj = SelectObject(hdc_mem, hbm.into());

        let blit_res = BitBlt(hdc_mem, 0, 0, width, height, Some(hdc_screen), 0, 0, SRCCOPY);

        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height, // top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };

        let mut bgra = vec![0u8; (width * height * 4) as usize];
        let lines = GetDIBits(
            hdc_mem,
            hbm,
            0,
            height as u32,
            Some(bgra.as_mut_ptr() as *mut _),
            &mut bmi,
            DIB_RGB_COLORS,
        );

        SelectObject(hdc_mem, old_obj);
        let _ = DeleteObject(hbm.into());
        let _ = DeleteDC(hdc_mem);
        ReleaseDC(None, hdc_screen);

        blit_res.context("BitBlt screen capture failed")?;
        if lines == 0 {
            anyhow::bail!("GetDIBits returned 0 scanlines");
        }

        // Convert BGRA -> RGBA
        for px in bgra.chunks_exact_mut(4) {
            px.swap(0, 2);
            px[3] = 255;
        }
        RgbaImage::from_raw(width as u32, height as u32, bgra)
            .context("Failed to construct RgbaImage from screen buffer")
    }
}

#[cfg(not(windows))]
fn capture_primary_display_rgba() -> Result<RgbaImage> {
    anyhow::bail!("Screen capture is only supported on Windows")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UiaElement {
    pub name: String,
    pub control_type: String,
    pub bounding_rect: [i32; 4],
    pub is_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UiaSnapshot {
    pub window_title: String,
    pub process_id: u32,
    pub elements: Vec<UiaElement>,
}

/// Read visible interactive UIA elements (buttons, edits, window titles) of the active foreground app.
#[cfg(windows)]
pub fn capture_uia_snapshot(max_elements: usize) -> Result<UiaSnapshot> {
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationElement,
        UIA_ButtonControlTypeId, UIA_CheckBoxControlTypeId, UIA_ComboBoxControlTypeId,
        UIA_DocumentControlTypeId, UIA_EditControlTypeId, UIA_HyperlinkControlTypeId,
        UIA_MenuItemControlTypeId, UIA_TabItemControlTypeId, UIA_WindowControlTypeId,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId,
    };

    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            anyhow::bail!("No active foreground window");
        }

        let mut title_buf = [0u16; 512];
        let len = GetWindowTextW(hwnd, &mut title_buf);
        let window_title = String::from_utf16_lossy(&title_buf[..len as usize]);

        let mut process_id: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut process_id));

        let automation: IUIAutomation =
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
                .context("Failed to create CUIAutomation")?;
        let root = automation
            .ElementFromHandle(hwnd)
            .context("ElementFromHandle failed")?;
        let walker = automation
            .ControlViewWalker()
            .context("ControlViewWalker failed")?;

        let mut elements = Vec::new();
        let mut stack: Vec<(IUIAutomationElement, usize)> = vec![(root, 0)];

        while let Some((el, depth)) = stack.pop() {
            if elements.len() >= max_elements {
                break;
            }
            let name = el.CurrentName().map(|s| s.to_string()).unwrap_or_default();
            let ctype_id = el.CurrentControlType().map(|c| c.0).unwrap_or(0);
            let rect = el.CurrentBoundingRectangle().unwrap_or_default();
            let enabled = el.CurrentIsEnabled().map(|b| b.as_bool()).unwrap_or(false);

            let control_label = match ctype_id {
                x if x == UIA_ButtonControlTypeId.0 => Some("Button"),
                x if x == UIA_EditControlTypeId.0 => Some("Edit"),
                x if x == UIA_DocumentControlTypeId.0 => Some("Document"),
                x if x == UIA_ComboBoxControlTypeId.0 => Some("ComboBox"),
                x if x == UIA_CheckBoxControlTypeId.0 => Some("CheckBox"),
                x if x == UIA_MenuItemControlTypeId.0 => Some("MenuItem"),
                x if x == UIA_TabItemControlTypeId.0 => Some("TabItem"),
                x if x == UIA_HyperlinkControlTypeId.0 => Some("Hyperlink"),
                x if x == UIA_WindowControlTypeId.0 => Some("Window"),
                _ => None,
            };

            if let Some(lbl) = control_label {
                let trimmed = name.trim();
                if !trimmed.is_empty() && (rect.right > rect.left) && (rect.bottom > rect.top) {
                    elements.push(UiaElement {
                        name: trimmed.to_string(),
                        control_type: lbl.to_string(),
                        bounding_rect: [rect.left, rect.top, rect.right, rect.bottom],
                        is_enabled: enabled,
                    });
                }
            }

            if depth < 5 {
                push_children(&walker, &el, depth + 1, &mut stack);
            }
        }

        Ok(UiaSnapshot {
            window_title,
            process_id,
            elements,
        })
    }
}

#[cfg(windows)]
unsafe fn push_children(
    walker: &windows::Win32::UI::Accessibility::IUIAutomationTreeWalker,
    parent: &windows::Win32::UI::Accessibility::IUIAutomationElement,
    next_depth: usize,
    stack: &mut Vec<(windows::Win32::UI::Accessibility::IUIAutomationElement, usize)>,
) {
    let mut children = Vec::new();
    if let Ok(mut curr) = walker.GetFirstChildElement(parent) {
        children.push(curr.clone());
        while let Ok(next) = walker.GetNextSiblingElement(&curr) {
            children.push(next.clone());
            curr = next;
            if children.len() >= 48 {
                break;
            }
        }
    }
    for child in children.into_iter().rev() {
        stack.push((child, next_depth));
    }
}

#[cfg(not(windows))]
pub fn capture_uia_snapshot(_max_elements: usize) -> Result<UiaSnapshot> {
    anyhow::bail!("UIA snapshot is only supported on Windows")
}
