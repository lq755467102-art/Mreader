use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::Path;
use std::time::UNIX_EPOCH;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocxRun {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub bold: bool,
    #[serde(default)]
    pub italic: bool,
    #[serde(default)]
    pub underline: bool,
    #[serde(default)]
    pub strike: bool,
    #[serde(default)]
    pub code: bool,
    #[serde(default)]
    pub line_break: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocxCell {
    #[serde(default)]
    pub runs: Vec<DocxRun>,
    #[serde(default)]
    pub header: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocxBlock {
    /// "paragraph" | "heading" | "bullet" | "ordered" | "quote" | "table" | "hr"
    pub kind: String,
    #[serde(default)]
    pub level: u8,
    #[serde(default)]
    pub align: String,
    #[serde(default)]
    pub runs: Vec<DocxRun>,
    #[serde(default)]
    pub rows: Vec<Vec<DocxCell>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocxDocument {
    #[serde(default)]
    pub blocks: Vec<DocxBlock>,
}

fn escape_xml(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            // Strip illegal XML 1.0 control chars except tab/LF/CR
            c if (c as u32) < 0x20 && c != '\t' && c != '\n' && c != '\r' => {}
            other => out.push(other),
        }
    }
    out
}

fn push_run_xml(xml: &mut String, run: &DocxRun) {
    if run.line_break {
        xml.push_str("<w:r><w:br/></w:r>");
        return;
    }
    if run.text.is_empty() {
        return;
    }

    let lines: Vec<&str> = run.text.split('\n').collect();
    xml.push_str("<w:r>");
    if run.bold || run.italic || run.underline || run.strike || run.code {
        xml.push_str("<w:rPr>");
        if run.bold {
            xml.push_str("<w:b/>");
        }
        if run.italic {
            xml.push_str("<w:i/>");
        }
        if run.underline {
            xml.push_str("<w:u w:val=\"single\"/>");
        }
        if run.strike {
            xml.push_str("<w:strike/>");
        }
        if run.code {
            xml.push_str("<w:rFonts w:ascii=\"Consolas\" w:hAnsi=\"Consolas\" w:cs=\"Consolas\"/>");
        }
        xml.push_str("</w:rPr>");
    }

    for (idx, part) in lines.iter().enumerate() {
        if idx > 0 {
            xml.push_str("<w:br/>");
        }
        if !part.is_empty() {
            xml.push_str("<w:t xml:space=\"preserve\">");
            xml.push_str(&escape_xml(part));
            xml.push_str("</w:t>");
        }
    }
    xml.push_str("</w:r>");
}

fn valid_align(align: &str) -> Option<&'static str> {
    match align.to_lowercase().as_str() {
        "center" => Some("center"),
        "right" => Some("right"),
        "justify" => Some("both"),
        "left" => Some("left"),
        _ => None,
    }
}

fn push_paragraph_xml(
    xml: &mut String,
    style: Option<&str>,
    align: &str,
    num_id: Option<u8>,
    ilvl: u8,
    runs: &[DocxRun],
) {
    xml.push_str("<w:p>");
    let jc = valid_align(align);
    if style.is_some() || jc.is_some() || num_id.is_some() {
        xml.push_str("<w:pPr>");
        if let Some(s) = style {
            xml.push_str(&format!("<w:pStyle w:val=\"{}\"/>", s));
        }
        if let Some(nid) = num_id {
            xml.push_str(&format!(
                "<w:numPr><w:ilvl w:val=\"{}\"/><w:numId w:val=\"{}\"/></w:numPr>",
                ilvl.min(4),
                nid
            ));
        }
        if let Some(a) = jc {
            xml.push_str(&format!("<w:jc w:val=\"{}\"/>", a));
        }
        xml.push_str("</w:pPr>");
    }
    for run in runs {
        push_run_xml(xml, run);
    }
    xml.push_str("</w:p>");
}

fn push_table_xml(xml: &mut String, rows: &[Vec<DocxCell>]) {
    if rows.is_empty() {
        return;
    }
    let max_cols = rows.iter().map(|r| r.len()).max().unwrap_or(1).max(1);
    let col_width = (9000 / max_cols).max(900);

    xml.push_str("<w:tbl>");
    xml.push_str(
        "<w:tblPr>\
         <w:tblW w:w=\"9000\" w:type=\"dxa\"/>\
         <w:tblBorders>\
           <w:top w:val=\"single\" w:sz=\"4\" w:space=\"0\" w:color=\"CCCCCC\"/>\
           <w:left w:val=\"single\" w:sz=\"4\" w:space=\"0\" w:color=\"CCCCCC\"/>\
           <w:bottom w:val=\"single\" w:sz=\"4\" w:space=\"0\" w:color=\"CCCCCC\"/>\
           <w:right w:val=\"single\" w:sz=\"4\" w:space=\"0\" w:color=\"CCCCCC\"/>\
           <w:insideH w:val=\"single\" w:sz=\"4\" w:space=\"0\" w:color=\"CCCCCC\"/>\
           <w:insideV w:val=\"single\" w:sz=\"4\" w:space=\"0\" w:color=\"CCCCCC\"/>\
         </w:tblBorders>\
         <w:tblCellMar>\
           <w:top w:w=\"80\" w:type=\"dxa\"/>\
           <w:left w:w=\"120\" w:type=\"dxa\"/>\
           <w:bottom w:w=\"80\" w:type=\"dxa\"/>\
           <w:right w:w=\"120\" w:type=\"dxa\"/>\
         </w:tblCellMar>\
         </w:tblPr>",
    );
    xml.push_str("<w:tblGrid>");
    for _ in 0..max_cols {
        xml.push_str(&format!("<w:gridCol w:w=\"{}\"/>", col_width));
    }
    xml.push_str("</w:tblGrid>");

    for row in rows {
        xml.push_str("<w:tr>");
        for c_idx in 0..max_cols {
            let cell = row.get(c_idx);
            let is_header = cell.map(|c| c.header).unwrap_or(false);
            xml.push_str("<w:tc>");
            xml.push_str("<w:tcPr>");
            xml.push_str(&format!("<w:tcW w:w=\"{}\" w:type=\"dxa\"/>", col_width));
            if is_header {
                xml.push_str("<w:shd w:val=\"clear\" w:color=\"auto\" w:fill=\"F2F2F2\"/>");
            }
            xml.push_str("</w:tcPr>");
            if let Some(c) = cell {
                if is_header {
                    let bold_runs: Vec<DocxRun> = c
                        .runs
                        .iter()
                        .map(|r| {
                            let mut copy = r.clone();
                            copy.bold = true;
                            copy
                        })
                        .collect();
                    push_paragraph_xml(xml, None, "", None, 0, &bold_runs);
                } else {
                    push_paragraph_xml(xml, None, "", None, 0, &c.runs);
                }
            } else {
                xml.push_str("<w:p/>");
            }
            xml.push_str("</w:tc>");
        }
        xml.push_str("</w:tr>");
    }

    xml.push_str("</w:tbl>");
}

fn build_document_xml(doc: &DocxDocument) -> String {
    let mut xml = String::with_capacity(4096);
    xml.push_str(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
         <w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"\
                     xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">\
         <w:body>",
    );

    if doc.blocks.is_empty() {
        xml.push_str("<w:p/>");
    } else {
        for block in &doc.blocks {
            match block.kind.as_str() {
                "heading" => {
                    let style = match block.level {
                        1 => "Heading1",
                        2 => "Heading2",
                        3 => "Heading3",
                        _ => "Heading4",
                    };
                    push_paragraph_xml(&mut xml, Some(style), &block.align, None, 0, &block.runs);
                }
                "bullet" => {
                    push_paragraph_xml(
                        &mut xml,
                        Some("ListParagraph"),
                        &block.align,
                        Some(1),
                        block.level,
                        &block.runs,
                    );
                }
                "ordered" => {
                    push_paragraph_xml(
                        &mut xml,
                        Some("ListParagraph"),
                        &block.align,
                        Some(2),
                        block.level,
                        &block.runs,
                    );
                }
                "quote" => {
                    push_paragraph_xml(
                        &mut xml,
                        Some("Quote"),
                        &block.align,
                        None,
                        0,
                        &block.runs,
                    );
                }
                "table" => {
                    push_table_xml(&mut xml, &block.rows);
                }
                "hr" => {
                    xml.push_str(
                        "<w:p><w:pPr><w:pBdr>\
                         <w:bottom w:val=\"single\" w:sz=\"6\" w:space=\"1\" w:color=\"CCCCCC\"/>\
                         </w:pBdr></w:pPr></w:p>",
                    );
                }
                _ => {
                    push_paragraph_xml(&mut xml, None, &block.align, None, 0, &block.runs);
                }
            }
        }
    }

    // Standard A4 page layout
    xml.push_str(
        "<w:sectPr>\
           <w:pgSz w:w=\"11906\" w:h=\"16838\"/>\
           <w:pgMar w:top=\"1440\" w:right=\"1440\" w:bottom=\"1440\" w:left=\"1440\" w:header=\"708\" w:footer=\"708\" w:gutter=\"0\"/>\
         </w:sectPr>\
         </w:body></w:document>",
    );
    xml
}

const CONTENT_TYPES_XML: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
</Types>
"#;

const ROOT_RELS_XML: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>
"#;

const DOC_RELS_XML: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
</Relationships>
"#;

const STYLES_XML: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei" w:cs="Calibri"/>
        <w:sz w:val="22"/>
        <w:szCs w:val="22"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr>
        <w:spacing w:after="160" w:line="276" w:lineRule="auto"/>
      </w:pPr>
    </w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="320" w:after="140"/><w:outlineLvl w:val="0"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="40"/><w:szCs w:val="40"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="260" w:after="120"/><w:outlineLvl w:val="1"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="220" w:after="100"/><w:outlineLvl w:val="2"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading4">
    <w:name w:val="heading 4"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="180" w:after="80"/><w:outlineLvl w:val="3"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Quote">
    <w:name w:val="Quote"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:ind w:left="480"/>
      <w:pBdr><w:left w:val="single" w:sz="18" w:space="12" w:color="888888"/></w:pBdr>
    </w:pPr>
    <w:rPr><w:color w:val="555555"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="ListParagraph">
    <w:name w:val="List Paragraph"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:ind w:left="480"/></w:pPr>
  </w:style>
</w:styles>
"#;

const NUMBERING_XML: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="0">
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/>
      <w:numFmt w:val="bullet"/>
      <w:lvlText w:val="•"/>
      <w:lvlJc w:val="left"/>
      <w:pPr><w:ind w:left="480" w:hanging="240"/></w:pPr>
    </w:lvl>
  </w:abstractNum>
  <w:abstractNum w:abstractNumId="1">
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/>
      <w:numFmt w:val="decimal"/>
      <w:lvlText w:val="%1."/>
      <w:lvlJc w:val="left"/>
      <w:pPr><w:ind w:left="480" w:hanging="240"/></w:pPr>
    </w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>
"#;

pub fn write_docx(path: &Path, doc: &DocxDocument) -> Result<(u64, u64), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建父目录: {}", e))?;
    }

    let tmp = crate::temp_sibling(path);
    let file = match std::fs::File::create(&tmp) {
        Ok(file) => file,
        Err(e) => return Err(format!("无法创建 Word 文件: {}", e)),
    };
    let mut zip = ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    let document_xml = build_document_xml(doc);
    let entries: [(&str, &str); 6] = [
        ("[Content_Types].xml", CONTENT_TYPES_XML),
        ("_rels/.rels", ROOT_RELS_XML),
        ("word/_rels/document.xml.rels", DOC_RELS_XML),
        ("word/styles.xml", STYLES_XML),
        ("word/numbering.xml", NUMBERING_XML),
        ("word/document.xml", &document_xml),
    ];

    for (name, body) in entries {
        zip.start_file(name, opts)
            .map_err(|e| format!("写入 Word 压缩条目失败 ({}): {}", name, e))?;
        zip.write_all(body.as_bytes())
            .map_err(|e| format!("写入 Word 内容失败 ({}): {}", name, e))?;
    }

    if let Err(err) = zip.finish() {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("完成 Word 文件封装失败: {}", err));
    }
    if let Err(err) = crate::replace_with_temp(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }

    let meta = std::fs::metadata(path).map_err(|e| format!("读取已保存文件信息失败: {}", e))?;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    Ok((meta.len(), mtime_ms))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn docx_write_produces_valid_ooxml_zip() {
        let dir = std::env::temp_dir().join("mreader_docx_test");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("roundtrip.docx");

        let doc = DocxDocument {
            blocks: vec![
                DocxBlock {
                    kind: "heading".to_string(),
                    level: 1,
                    align: "left".to_string(),
                    runs: vec![DocxRun {
                        text: "项目周报 & 计划".to_string(),
                        bold: false,
                        italic: false,
                        underline: false,
                        strike: false,
                        code: false,
                        line_break: false,
                    }],
                    rows: vec![],
                },
                DocxBlock {
                    kind: "paragraph".to_string(),
                    level: 0,
                    align: "center".to_string(),
                    runs: vec![
                        DocxRun {
                            text: "重点".to_string(),
                            bold: true,
                            italic: true,
                            underline: true,
                            strike: false,
                            code: false,
                            line_break: false,
                        },
                        DocxRun {
                            text: " <内容>".to_string(),
                            bold: false,
                            italic: false,
                            underline: false,
                            strike: false,
                            code: false,
                            line_break: false,
                        },
                    ],
                    rows: vec![],
                },
                DocxBlock {
                    kind: "bullet".to_string(),
                    level: 0,
                    align: String::new(),
                    runs: vec![DocxRun {
                        text: "第一条清单".to_string(),
                        bold: false,
                        italic: false,
                        underline: false,
                        strike: false,
                        code: false,
                        line_break: false,
                    }],
                    rows: vec![],
                },
                DocxBlock {
                    kind: "table".to_string(),
                    level: 0,
                    align: String::new(),
                    runs: vec![],
                    rows: vec![vec![
                        DocxCell {
                            header: true,
                            runs: vec![DocxRun {
                                text: "列一".to_string(),
                                bold: true,
                                italic: false,
                                underline: false,
                                strike: false,
                                code: false,
                                line_break: false,
                            }],
                        },
                        DocxCell {
                            header: true,
                            runs: vec![DocxRun {
                                text: "列二".to_string(),
                                bold: true,
                                italic: false,
                                underline: false,
                                strike: false,
                                code: false,
                                line_break: false,
                            }],
                        },
                    ]],
                },
            ],
        };

        let (size, _) = write_docx(&path, &doc).expect("write_docx should succeed");
        assert!(size > 300);

        let file = std::fs::File::open(&path).expect("open saved docx");
        let mut archive = zip::ZipArchive::new(file).expect("valid zip archive");
        let mut xml = String::new();
        archive
            .by_name("word/document.xml")
            .expect("word/document.xml must exist")
            .read_to_string(&mut xml)
            .expect("read document.xml");

        assert!(xml.contains("Heading1"));
        assert!(xml.contains("项目周报 &amp; 计划"));
        assert!(xml.contains("&lt;内容&gt;"));
        assert!(xml.contains("<w:b/>"));
        assert!(xml.contains("<w:u w:val=\"single\"/>"));
        assert!(xml.contains("<w:tbl>"));

        let _ = std::fs::remove_file(&path);
    }
}
