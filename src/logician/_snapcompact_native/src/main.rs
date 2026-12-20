//! Bounded JSON bridge around the pinned upstream glyph rasterizer.
use anyhow::{Context, Result, bail};
use fontdb::Database;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    io::{self, Read},
    sync::{Arc, LazyLock},
};

mod upstream;

fn system_font_db() -> &'static Arc<Database> {
    static DB: LazyLock<Arc<Database>> = LazyLock::new(|| {
        let mut database = Database::new();
        database.load_system_fonts();
        Arc::new(database)
    });
    &DB
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    text: String,
    size: u32,
    cell_width: u32,
    cell_height: u32,
    wide_cells: bool,
    max_frames: usize,
}

#[derive(Debug, Serialize)]
struct Response {
    frames: Vec<String>,
    text: String,
    fallback_ratio: f64,
    fallback_characters: usize,
    font_id: u32,
}

fn layout_char(ch: char) -> bool {
    matches!(ch, ' ' | '\n' | '\u{e}' | '\u{f}' | '█')
}

// Port of fitToSingleFont: admit ASCII first, then non-ASCII in stable frequency
// order; use a single font for the entire transcript and refuse >5% degradation.
fn fit(text: &str) -> Result<(u32, String, usize, f64)> {
    let mut counts = Vec::<(char, usize)>::new();
    let mut indexes = HashMap::<char, usize>::new();
    let mut graphics = 0;
    for ch in text.chars().filter(|&ch| !layout_char(ch)) {
        graphics += 1;
        if let Some(&index) = indexes.get(&ch) {
            counts[index].1 += 1;
        } else {
            indexes.insert(ch, counts.len());
            counts.push((ch, 1));
        }
    }
    let mut admitted = String::from("?");
    for &(ch, _) in &counts {
        if ch.is_ascii() {
            admitted.push(ch);
        }
    }
    let mut font = upstream::resolve_font(&admitted).context("No font covers ASCII")?;
    let mut rest: Vec<_> = counts
        .iter()
        .copied()
        .filter(|(ch, _)| !ch.is_ascii())
        .collect();
    rest.sort_by_key(|item| std::cmp::Reverse(item.1));
    let mut dropped = Vec::new();
    let mut fallback = 0;
    for (ch, count) in rest {
        admitted.push(ch);
        if let Some(covering) = upstream::resolve_font(&admitted) {
            font = covering;
        } else {
            admitted.pop();
            dropped.push(ch);
            fallback += count;
        }
    }
    let ratio = if graphics == 0 {
        0.0
    } else {
        fallback as f64 / graphics as f64
    };
    if ratio > 0.05 {
        bail!(
            "No single font covers enough text ({:.1}% fallback)",
            ratio * 100.0
        );
    }
    let fitted = text
        .chars()
        .map(|ch| if dropped.contains(&ch) { '?' } else { ch })
        .collect();
    Ok((font, fitted, fallback, ratio))
}

fn wide(ch: char) -> bool {
    matches!(ch as u32, 0x1100..=0x115f | 0x2e80..=0x2eff | 0x2f00..=0x2fdf |
        0x3000..=0x303e | 0x3041..=0x33ff | 0x3400..=0x4dbf | 0x4e00..=0x9fff |
        0xa000..=0xa4cf | 0xac00..=0xd7a3 | 0xf900..=0xfaff | 0xfe30..=0xfe4f |
        0xff00..=0xff60 | 0xffe0..=0xffe6 | 0x20000..=0x2fffd | 0x30000..=0x3fffd)
}

// Port of paginateCells; dim controls are zero-width, and wide glyphs never
// straddle a row or page. Frames are contiguous substrings, in input order.
fn paginate(text: &str, cols: usize, rows: usize, wide_cells: bool) -> Vec<String> {
    let mut pages = Vec::new();
    let (mut start, mut cell, mut has_cell) = (0, 0, false);
    for (index, ch) in text.char_indices() {
        if matches!(ch, '\u{e}' | '\u{f}') {
            continue;
        }
        let units = if wide_cells && wide(ch) { 2 } else { 1 };
        let mut at = cell;
        if units == 2 && cols >= 2 && at % cols == cols - 1 {
            at += 1;
        }
        if has_cell && at + units > cols * rows {
            pages.push(text[start..index].to_owned());
            start = index;
            at = 0;
        }
        cell = at + units;
        has_cell = true;
    }
    if has_cell {
        pages.push(text[start..].to_owned());
    }
    pages
}

fn render(request: Request) -> Result<Response> {
    if request.text.len() > 1024 * 1024 || request.max_frames == 0 || request.max_frames > 16 {
        bail!("Invalid source or frame budget");
    }
    if !(64..=2576).contains(&request.size)
        || !(5..=32).contains(&request.cell_width)
        || !(8..=32).contains(&request.cell_height)
    {
        bail!("Invalid frame geometry");
    }
    let (font_id, text, fallback_characters, fallback_ratio) = fit(&request.text)?;
    let pages = paginate(
        &text,
        (request.size / request.cell_width) as usize,
        (request.size / request.cell_height) as usize,
        request.wide_cells,
    );
    if pages.len() > request.max_frames {
        bail!(
            "Archive exceeds its image budget ({} frames, {} available)",
            pages.len(),
            request.max_frames
        );
    }
    let mut frames = Vec::with_capacity(pages.len());
    for page in pages {
        frames.push(upstream::render_snapcompact_png_sync(
            page,
            upstream::SnapcompactRenderOptions {
                size: request.size,
                font_id,
                cell_width: request.cell_width,
                cell_height: request.cell_height,
                wide_cells: Some(request.wide_cells),
                variant: Some("bw".into()),
                line_repeat: Some(1),
                columns: Some(1),
            },
        )?);
    }
    Ok(Response {
        frames,
        text,
        fallback_ratio,
        fallback_characters,
        font_id,
    })
}

fn main() {
    let result = (|| -> Result<()> {
        let mut input = String::new();
        io::stdin()
            .take(2 * 1024 * 1024 + 1)
            .read_to_string(&mut input)?;
        if input.len() > 2 * 1024 * 1024 {
            bail!("Renderer request exceeds 2 MiB");
        }
        let response = render(serde_json::from_str(&input)?)?;
        println!("{}", serde_json::to_string(&response)?);
        Ok(())
    })();
    if let Err(error) = result {
        eprintln!("{error:#}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pages_preserve_unicode_and_controls_without_row_splits() {
        let pages = paginate("ab漢c\u{e}ef\u{f}", 3, 2, true);
        assert_eq!(pages.concat(), "ab漢c\u{e}ef\u{f}");
        assert_eq!(pages[0], "ab漢c\u{e}");
    }
    #[test]
    fn budget_does_not_silently_drop_pages() {
        assert!(
            render(Request {
                text: "X".repeat(1000),
                size: 64,
                cell_width: 8,
                cell_height: 22,
                wide_cells: true,
                max_frames: 1
            })
            .unwrap_err()
            .to_string()
            .contains("budget")
        );
    }
}
