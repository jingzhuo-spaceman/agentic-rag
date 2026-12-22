#!/usr/bin/env python3
"""Generate synthetic Chinese RAG fixtures without network or project dependencies.

Requires Python 3 and macOS with Swift, AppKit, and a Chinese system font.
Run: python3 eval/multiformat-fixtures.py /tmp/multiformat-fixtures
"""

import argparse
import html
import subprocess
import tempfile
import zipfile
from pathlib import Path


DOCS = {
    "docx": [
        ("海岚仓配送方案", ["海岚仓冷链项目：周转箱标准容量为48箱。", "海岚仓冷链项目：异常签收须在2小时内上报。"]),
        ("青禾门店补货规则", ["青禾门店春季补货：安全库存为120件。", "青禾门店春季补货：审批负责人是林澈。"]),
        ("星港客服升级手册", ["星港客服夜班：首次响应目标为8分钟。", "星港客服夜班：升级渠道为值班群蓝帆。"]),
    ],
    "xlsx": [
        ("海岚仓四月出货台账", ["海岚仓四月冷链出货：实际出货量为360箱。", "海岚仓四月冷链出货：退货量为12箱。"]),
        ("青禾门店四月销售台账", ["青禾门店四月销售：实际销量为280件。", "青禾门店四月销售：缺货损失为16件。"]),
        ("星港客服四月工单台账", ["星港客服四月工单：已解决数量为420单。", "星港客服四月工单：超时数量为21单。"]),
    ],
    "png": [
        ("海岚仓五月调度牌", ["海岚仓五月冷链调度：计划出货量为400箱。", "海岚仓五月冷链调度：承运班组为云杉队。"]),
        ("青禾门店五月目标牌", ["青禾门店五月销售目标：计划销量为320件。", "青禾门店五月销售目标：盘点日期为5月18日。"]),
        ("星港客服五月看板", ["星港客服五月工单目标：计划解决数量为450单。", "星港客服五月工单目标：复盘负责人是沈舟。"]),
    ],
    "md": [
        ("海岚仓常温配送备忘", ["海岚仓常温项目：周转箱标准容量为46箱。", "海岚仓常温项目：异常签收须在3小时内上报。"]),
        ("海岚仓三月出货记录", ["海岚仓三月冷链出货：实际出货量为350箱。", "海岚仓三月冷链出货：退货量为10箱。"]),
        ("青禾门店秋季规则", ["青禾门店秋季补货：安全库存为110件。", "青禾门店秋季补货：审批负责人是林远。"]),
        ("青禾门店三月销售", ["青禾门店三月销售：实际销量为270件。", "青禾门店三月销售：缺货损失为14件。"]),
        ("星港客服白班手册", ["星港客服白班：首次响应目标为6分钟。", "星港客服白班：升级渠道为值班群青帆。"]),
        ("星港客服三月工单", ["星港客服三月工单：已解决数量为410单。", "星港客服三月工单：超时数量为19单。"]),
    ],
}


def xml(value):
    return html.escape(value, quote=True)


def package(path, files):
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, content in files.items():
            info = zipfile.ZipInfo(name, (2020, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, content.encode("utf-8"))


def docx(path, title, lines):
    paragraphs = "".join(f'<w:p><w:r><w:t>{xml(line)}</w:t></w:r></w:p>' for line in [title, *lines])
    package(path, {
        "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        "_rels/.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
        "word/document.xml": f'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>{paragraphs}<w:sectPr/></w:body></w:document>',
    })


def xlsx(path, title, lines):
    rows = [["项目", "指标", "数值"]]
    for line in lines:
        subject, fact = line.rstrip("。").split("：")
        metric, value = fact.split("为")
        rows.append([subject, metric, value])
    sheet = "".join('<row r="%d">%s</row>' % (index, "".join(
        '<c r="%s%d" t="inlineStr"><is><t>%s</t></is></c>' % (chr(65 + column), index, xml(value))
        for column, value in enumerate(row))) for index, row in enumerate(rows, 1))
    package(path, {
        "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
        "_rels/.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
        "xl/workbook.xml": f'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="{xml(title[:31])}" sheetId="1" r:id="rId1"/></sheets></workbook>',
        "xl/_rels/workbook.xml.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
        "xl/worksheets/sheet1.xml": f'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="3" width="30" customWidth="1"/></cols><sheetData>{sheet}</sheetData></worksheet>',
    })


SWIFT = r'''
import AppKit
import Foundation
let args = CommandLine.arguments
let hard = args[2] == "hard"
let width = hard ? 1100 : 1500
let height = hard ? 360 : 420
let image = NSImage(size: NSSize(width: width, height: height))
image.lockFocus()
NSColor.white.setFill()
NSRect(x: 0, y: 0, width: width, height: height).fill()
let color = hard ? NSColor(calibratedWhite: 0.28, alpha: 1) : NSColor.black
let font = NSFont(name: "PingFangSC-Regular", size: hard ? 34 : 42) ?? NSFont.systemFont(ofSize: hard ? 34 : 42)
let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color]
for (index, line) in args[3...].enumerated() {
    (line as NSString).draw(at: NSPoint(x: 35, y: height - 85 - index * 105), withAttributes: attrs)
}
image.unlockFocus()
guard let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
      let png = bitmap.representation(using: .png, properties: [:]) else { fatalError("PNG rendering failed") }
try png.write(to: URL(fileURLWithPath: args[1]))
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("output", type=Path, help="output directory (created if needed)")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="rag-fixture-") as temporary:
        swift = Path(temporary) / "render.swift"
        swift.write_text(SWIFT, encoding="utf-8")
        for kind, documents in DOCS.items():
            for index, (title, lines) in enumerate(documents, 1):
                path = args.output / f"{kind}-{index:02}.{kind}"
                if kind == "docx":
                    docx(path, title, lines)
                elif kind == "xlsx":
                    xlsx(path, title, lines)
                elif kind == "png":
                    subprocess.run(["swift", str(swift), str(path.resolve()), "hard" if index == 3 else "normal", title, *lines], check=True)
                else:
                    path.write_text(f"# {title}\n\n" + "\n\n".join(lines) + "\n", encoding="utf-8")
                print(path)


if __name__ == "__main__":
    main()
