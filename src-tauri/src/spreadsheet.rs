use calamine::{open_workbook_auto, Data, Reader};
use rust_xlsxwriter::{Color, Format, Workbook};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::UNIX_EPOCH;

const MAX_ROWS_PER_SHEET: usize = 20_000;
const MAX_COLS_PER_SHEET: usize = 200;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetData {
    pub name: String,
    pub rows: Vec<Vec<String>>,
    pub total_rows: usize,
    pub total_cols: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpreadsheetPayload {
    pub path: String,
    pub dir_path: String,
    pub size: u64,
    pub mtime_ms: u64,
    pub sheets: Vec<SheetData>,
}

fn format_float(v: f64) -> String {
    if v.is_nan() || v.is_infinite() {
        return String::new();
    }
    if v.fract() == 0.0 && v.abs() < 1e15 {
        format!("{}", v as i64)
    } else {
        // Trim noisy IEEE 754 representation while preserving meaningful decimals
        let s = format!("{:.10}", v);
        let trimmed = s.trim_end_matches('0').trim_end_matches('.');
        trimmed.to_string()
    }
}

fn format_cell(cell: &Data) -> String {
    match cell {
        Data::Empty => String::new(),
        Data::String(s) => s.clone(),
        Data::Int(i) => i.to_string(),
        Data::Float(f) => format_float(*f),
        Data::Bool(b) => {
            if *b {
                "TRUE".to_string()
            } else {
                "FALSE".to_string()
            }
        }
        Data::DateTime(dt) => {
            if let Some(naive) = dt.as_datetime() {
                let formatted = format!("{}", naive);
                if let Some(date_only) = formatted.strip_suffix(" 00:00:00") {
                    date_only.to_string()
                } else {
                    formatted
                }
            } else {
                format_float(dt.as_f64())
            }
        }
        Data::DateTimeIso(s) => s.clone(),
        Data::DurationIso(s) => s.clone(),
        Data::Error(e) => format!("#{:?}", e),
    }
}

pub fn read_spreadsheet(path: &Path) -> Result<SpreadsheetPayload, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("无法读取文件信息: {}", e))?;
    let size = meta.len();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let mut workbook = open_workbook_auto(path)
        .map_err(|e| format!("无法解析表格文件（请确认文件未损坏且未被加密）: {}", e))?;

    let sheet_names = workbook.sheet_names().to_vec();
    let mut sheets = Vec::with_capacity(sheet_names.len());

    for name in sheet_names {
        let range = match workbook.worksheet_range(&name) {
            Ok(r) => r,
            Err(_) => {
                sheets.push(SheetData {
                    name,
                    rows: vec![vec![String::new()]],
                    total_rows: 0,
                    total_cols: 0,
                    truncated: false,
                });
                continue;
            }
        };

        let (total_rows, total_cols) = range.get_size();
        let truncated = total_rows > MAX_ROWS_PER_SHEET || total_cols > MAX_COLS_PER_SHEET;
        let take_rows = total_rows.min(MAX_ROWS_PER_SHEET);
        let take_cols = total_cols.min(MAX_COLS_PER_SHEET);

        let mut rows: Vec<Vec<String>> = Vec::with_capacity(take_rows);
        for r in range.rows().take(take_rows) {
            let mut row_vec: Vec<String> = Vec::with_capacity(take_cols);
            for c in r.iter().take(take_cols) {
                row_vec.push(format_cell(c));
            }
            while row_vec.len() < take_cols {
                row_vec.push(String::new());
            }
            rows.push(row_vec);
        }

        // Remove completely empty trailing rows
        while rows.len() > 1 && rows.last().map(|r| r.iter().all(|c| c.is_empty())).unwrap_or(false) {
            rows.pop();
        }

        if rows.is_empty() {
            rows.push(vec![String::new()]);
        }

        sheets.push(SheetData {
            name,
            rows,
            total_rows,
            total_cols,
            truncated,
        });
    }

    if sheets.is_empty() {
        sheets.push(SheetData {
            name: "Sheet1".to_string(),
            rows: vec![vec![String::new()]],
            total_rows: 0,
            total_cols: 0,
            truncated: false,
        });
    }

    let dir_path = path
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();

    Ok(SpreadsheetPayload {
        path: path.to_string_lossy().to_string(),
        dir_path,
        size,
        mtime_ms,
        sheets,
    })
}

fn exact_number(raw: &str) -> Option<f64> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let unsigned = s.strip_prefix('-').unwrap_or(s);
    if unsigned.is_empty() || unsigned.chars().any(|c| !(c.is_ascii_digit() || c == '.')) {
        return None;
    }
    if unsigned.matches('.').count() > 1 {
        return None;
    }
    let (int_part, frac_part) = match unsigned.split_once('.') {
        Some((i, f)) => (i, Some(f)),
        None => (unsigned, None),
    };
    if int_part.is_empty() || int_part.bytes().any(|b| !b.is_ascii_digit()) {
        return None;
    }
    if int_part.len() > 1 && int_part.starts_with('0') {
        return None;
    }
    if let Some(frac) = frac_part {
        if frac.is_empty() || frac.bytes().any(|b| !b.is_ascii_digit()) {
            return None;
        }
    }
    let significant = int_part.trim_start_matches('0').len()
        + frac_part.map(|f| f.trim_end_matches('0').len()).unwrap_or(0);
    if significant > 15 {
        return None;
    }
    let num = s.parse::<f64>().ok()?;
    if !num.is_finite() {
        return None;
    }
    let back = if let Some(frac) = frac_part {
        format!("{:.*}", frac.len(), num)
    } else if num.fract() == 0.0 {
        format!("{}", num as i64)
    } else {
        return None;
    };
    if back == s {
        Some(num)
    } else {
        None
    }
}

fn sanitize_sheet_name(raw: &str, idx: usize) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !matches!(c, ':' | '\\' | '/' | '?' | '*' | '[' | ']'))
        .take(31)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        format!("Sheet{}", idx + 1)
    } else {
        trimmed.to_string()
    }
}

pub fn write_xlsx(path: &Path, sheets: &[SheetData]) -> Result<(u64, u64), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建目标目录: {}", e))?;
    }

    let mut workbook = Workbook::new();
    let header_format = Format::new()
        .set_bold()
        .set_background_color(Color::RGB(0xF1F5F9));

    let effective_sheets: Vec<SheetData> = if sheets.is_empty() {
        vec![SheetData {
            name: "Sheet1".to_string(),
            rows: vec![vec![String::new()]],
            total_rows: 1,
            total_cols: 1,
            truncated: false,
        }]
    } else {
        sheets.to_vec()
    };

    for (idx, sheet) in effective_sheets.iter().enumerate() {
        let worksheet = workbook.add_worksheet();
        let safe_name = sanitize_sheet_name(&sheet.name, idx);
        let _ = worksheet.set_name(&safe_name);

        let mut col_widths: Vec<usize> = Vec::new();

        for (r_idx, row) in sheet.rows.iter().enumerate() {
            for (c_idx, val) in row.iter().enumerate() {
                if c_idx >= col_widths.len() {
                    col_widths.resize(c_idx + 1, 8);
                }
                let char_len = val.chars().count().min(48);
                if char_len + 3 > col_widths[c_idx] {
                    col_widths[c_idx] = char_len + 3;
                }

                let row_u32 = r_idx as u32;
                let col_u16 = c_idx as u16;
                if r_idx == 0 {
                    worksheet
                        .write_string_with_format(row_u32, col_u16, val, &header_format)
                        .map_err(|e| format!("写入表头失败: {}", e))?;
                } else if let Some(num) = exact_number(val) {
                    worksheet
                        .write_number(row_u32, col_u16, num)
                        .map_err(|e| format!("写入数值失败: {}", e))?;
                } else {
                    worksheet
                        .write_string(row_u32, col_u16, val)
                        .map_err(|e| format!("写入单元格失败: {}", e))?;
                }
            }
        }

        for (c_idx, width) in col_widths.iter().enumerate() {
            let _ = worksheet.set_column_width(c_idx as u16, (*width as f64).clamp(10.0, 44.0));
        }
    }

    let tmp = crate::temp_sibling(path);
    if let Err(err) = workbook.save(&tmp) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("保存 Excel 文件失败: {}", err));
    }
    if let Err(err) = crate::replace_with_temp(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }

    let meta = std::fs::metadata(path).map_err(|e| format!("读取已保存文件信息失败: {}", e))?;
    let size = meta.len();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    Ok((size, mtime_ms))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xlsx_write_and_read_roundtrip() {
        let dir = std::env::temp_dir().join("mreader_xlsx_test");
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("roundtrip.xlsx");
        let sheets = vec![
            SheetData {
                name: "工作表一".to_string(),
                rows: vec![
                    vec!["名称".to_string(), "数量".to_string(), "编码".to_string()],
                    vec![
                        "笔记本".to_string(),
                        "42".to_string(),
                        "007".to_string(),
                        "110101199001011234".to_string(),
                        "0.5".to_string(),
                    ],
                    vec!["单价".to_string(), "19.5".to_string(), "A-1".to_string(), "".to_string(), "".to_string()],
                ],
                total_rows: 3,
                total_cols: 3,
                truncated: false,
            },
            SheetData {
                name: "汇总".to_string(),
                rows: vec![vec!["状态".to_string()], vec!["完成".to_string()]],
                total_rows: 2,
                total_cols: 1,
                truncated: false,
            },
        ];

        let (size, _) = write_xlsx(&file, &sheets).expect("write_xlsx should succeed");
        assert!(size > 0);

        let loaded = read_spreadsheet(&file).expect("read_spreadsheet should succeed");
        assert_eq!(loaded.sheets.len(), 2);
        assert_eq!(loaded.sheets[0].name, "工作表一");
        assert_eq!(loaded.sheets[0].rows[0], vec!["名称", "数量", "编码", "", ""]);
        assert_eq!(
            loaded.sheets[0].rows[1],
            vec!["笔记本", "42", "007", "110101199001011234", "0.5"]
        );
        assert_eq!(loaded.sheets[0].rows[2][1], "19.5");
        assert_eq!(loaded.sheets[1].name, "汇总");
        assert_eq!(loaded.sheets[1].rows[1], vec!["完成"]);

        let _ = std::fs::remove_file(&file);
        let _ = std::fs::remove_dir(&dir);
    }
}
