import type { TimeSeries } from "../types";
import {
  buildWideTimeSeriesTable,
  downloadBlob,
  formatLocalTimestamp,
} from "./csv";

export interface WorkbookSheet {
  name: string;
  headers: string[];
  rows: Array<Array<string | number | boolean | null | undefined>>;
}

const INVALID_SHEET_CHARS_RE = /[\\/?*[\]:]/g;
const INVALID_XML_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]/g;
const EXCEL_MAX_ROWS = 1_048_576;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const textEncoder = new TextEncoder();

function encodeUtf8(str: string): Uint8Array {
  return textEncoder.encode(str);
}

interface ZipEntryInput {
  name: string;
  data: Uint8Array;
}

function buildStoredZip(entries: ZipEntryInput[]): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encodeUtf8(entry.name);
    const crc = crc32(entry.data);
    const size = entry.data.length;

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lView = new DataView(localHeader.buffer);
    lView.setUint32(0, 0x04034b50, true);
    lView.setUint16(4, 20, true);
    lView.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lView.setUint16(8, 0, true); // compression: store
    lView.setUint16(10, 0, true);
    lView.setUint16(12, 0x5421, true);
    lView.setUint32(14, crc, true);
    lView.setUint32(18, size, true);
    lView.setUint32(22, size, true);
    lView.setUint16(26, nameBytes.length, true);
    lView.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, entry.data);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cView = new DataView(centralHeader.buffer);
    cView.setUint32(0, 0x02014b50, true);
    cView.setUint16(4, 20, true);
    cView.setUint16(6, 20, true);
    cView.setUint16(8, 0x0800, true);
    cView.setUint16(10, 0, true);
    cView.setUint16(12, 0, true);
    cView.setUint16(14, 0x5421, true);
    cView.setUint32(16, crc, true);
    cView.setUint32(20, size, true);
    cView.setUint32(24, size, true);
    cView.setUint16(28, nameBytes.length, true);
    cView.setUint16(30, 0, true);
    cView.setUint16(32, 0, true);
    cView.setUint16(34, 0, true);
    cView.setUint16(36, 0, true);
    cView.setUint32(38, 0, true);
    cView.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + size;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const eView = new DataView(eocd.buffer);
  eView.setUint32(0, 0x06054b50, true);
  eView.setUint16(4, 0, true);
  eView.setUint16(6, 0, true);
  eView.setUint16(8, entries.length, true);
  eView.setUint16(10, entries.length, true);
  eView.setUint32(12, centralSize, true);
  eView.setUint32(16, offset, true);
  eView.setUint16(20, 0, true);

  const totalLength = offset + centralSize + eocd.length;
  const output = new Uint8Array(totalLength);
  let cursor = 0;
  for (const part of localParts) {
    output.set(part, cursor);
    cursor += part.length;
  }
  for (const part of centralParts) {
    output.set(part, cursor);
    cursor += part.length;
  }
  output.set(eocd, cursor);
  return output;
}

function colLetter(index: number): string {
  let n = index + 1;
  let result = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

function escapeXml(value: string): string {
  return value
    .replace(INVALID_XML_CHARS_RE, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function sanitizeSheetName(raw: string, used: Set<string>): string {
  const cleaned = (raw || "Dados")
    .trim()
    .replace(INVALID_SHEET_CHARS_RE, "_")
    .replace(/^'+|'+$/g, "");
  const base = (cleaned || "Dados").slice(0, 31);
  let candidate = base;
  let suffixNum = 2;
  while (used.has(candidate.toLowerCase())) {
    const suffix = ` (${suffixNum})`;
    candidate = base.slice(0, Math.max(1, 31 - suffix.length)) + suffix;
    suffixNum += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function renderCell(
  ref: string,
  value: string | number | boolean | null | undefined,
  styleAttr = "",
): string {
  if (value === null || value === undefined || value === "") {
    return `<c r="${ref}"${styleAttr}/>`;
  }
  if (typeof value === "boolean") {
    return `<c r="${ref}"${styleAttr} t="b"><v>${value ? 1 : 0}</v></c>`;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return `<c r="${ref}"${styleAttr}><v>${value}</v></c>`;
  }
  const text = escapeXml(String(value));
  const preserve = text.startsWith(" ") || text.endsWith(" ") ? ' xml:space="preserve"' : "";
  return `<c r="${ref}"${styleAttr} t="inlineStr"><is><t${preserve}>${text}</t></is></c>`;
}

function renderSheetXml(sheet: WorkbookSheet): Uint8Array {
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '<sheetViews><sheetView workbookViewId="0">',
    '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>',
    "</sheetView></sheetViews>",
    "<sheetData>",
  ];

  const headerCells = sheet.headers
    .map((h, idx) => renderCell(`${colLetter(idx)}1`, h, ' s="1"'))
    .join("");
  parts.push(`<row r="1">${headerCells}</row>`);

  const maxRows = Math.min(sheet.rows.length, EXCEL_MAX_ROWS - 1);
  for (let r = 0; r < maxRows; r += 1) {
    const rowNum = r + 2;
    const row = sheet.rows[r];
    const rowCells = row
      .map((val, cIdx) => renderCell(`${colLetter(cIdx)}${rowNum}`, val))
      .join("");
    parts.push(`<row r="${rowNum}">${rowCells}</row>`);
  }

  parts.push("</sheetData></worksheet>");
  return encodeUtf8(parts.join(""));
}

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/></font>
  </fonts>
  <fills count="2">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
  </fills>
  <borders count="1">
    <border><left/><right/><top/><bottom/><diagonal/></border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
  </cellXfs>
</styleSheet>`;

const RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

export function buildXlsxBytes(rawSheets: WorkbookSheet[]): Uint8Array {
  const input = rawSheets.length > 0 ? rawSheets : [{ name: "Dados", headers: ["info"], rows: [["Sem dados."]] }];
  const usedNames = new Set<string>();
  const sheets = input.map((sheet) => ({
    ...sheet,
    name: sanitizeSheetName(sheet.name, usedNames),
  }));

  const sheetOverrides = sheets
    .map(
      (_, idx) =>
        `<Override PartName="/xl/worksheets/sheet${idx + 1}.xml" ` +
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
    )
    .join("");
  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    sheetOverrides +
    "</Types>";

  const sheetNodes = sheets
    .map(
      (sheet, idx) =>
        `<sheet name="${escapeXml(sheet.name)}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`,
    )
    .join("");
  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets>${sheetNodes}</sheets></workbook>`;

  const wbRelsNodes = sheets
    .map(
      (_, idx) =>
        `<Relationship Id="rId${idx + 1}" ` +
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" ' +
        `Target="worksheets/sheet${idx + 1}.xml"/>`,
    )
    .join("");
  const stylesRel =
    `<Relationship Id="rId${sheets.length + 1}" ` +
    'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" ' +
    'Target="styles.xml"/>';
  const workbookRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    wbRelsNodes +
    stylesRel +
    "</Relationships>";

  const entries: ZipEntryInput[] = [
    { name: "[Content_Types].xml", data: encodeUtf8(contentTypesXml) },
    { name: "_rels/.rels", data: encodeUtf8(RELS_XML) },
    { name: "xl/workbook.xml", data: encodeUtf8(workbookXml) },
    { name: "xl/_rels/workbook.xml.rels", data: encodeUtf8(workbookRelsXml) },
    { name: "xl/styles.xml", data: encodeUtf8(STYLES_XML) },
    ...sheets.map((sheet, idx) => ({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      data: renderSheetXml(sheet),
    })),
  ];

  return buildStoredZip(entries);
}

export function buildTimeSeriesXlsx(
  timeSeries: TimeSeries,
  timezone = "America/Sao_Paulo",
): Uint8Array {
  const wide = buildWideTimeSeriesTable(timeSeries, timezone);
  const sheets: WorkbookSheet[] = [
    {
      name: "Consolidado",
      headers: wide.headers,
      rows: wide.rows,
    },
  ];

  const seriesHeaders = [
    "timestamp_utc",
    "timestamp_local",
    "tag_id",
    "tag_name",
    "display_name",
    "equipment",
    "section",
    "variable_type",
    "unit",
    "value",
    "value_type",
    "good",
    "questionable",
    "substituted",
  ];

  for (const series of timeSeries.series) {
    const baseName = series.unit
      ? `${series.display_name} (${series.unit})`
      : series.display_name || series.tag_name;
    const sheetTitle = series.context_label ? `${baseName} [${series.context_label}]` : baseName;
    const rows = series.points
      .filter((point) => !point.is_render_sentinel && !point.is_boundary_seed && !point.filtered_out)
      .map((point) => [
        point.timestamp,
        formatLocalTimestamp(point.timestamp, timezone),
        series.original_tag_id ?? series.tag_id,
        series.tag_name,
        series.display_name,
        series.equipment ?? "",
        series.section ?? "",
        series.variable_type ?? "",
        series.unit ?? "",
        point.value ?? null,
        point.value === null || point.value === undefined ? "null" : typeof point.value,
        Boolean(point.good),
        Boolean(point.questionable),
        Boolean(point.substituted),
      ]);
    sheets.push({
      name: sheetTitle,
      headers: seriesHeaders,
      rows,
    });
  }

  return buildXlsxBytes(sheets);
}

export function buildXlsxFilename(timeSeries: TimeSeries, fallback: string): string {
  const equipment = timeSeries.series[0]?.equipment ?? fallback;
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const safe = (equipment || fallback).replace(/[^A-Za-z0-9._-]+/g, "_");
  return `pi-analytics-data_${safe}_${stamp}.xlsx`;
}

export function downloadTimeSeriesXlsx(
  timeSeries: TimeSeries,
  prefix = "consulta",
  timezone = "America/Sao_Paulo",
): void {
  const bytes = buildTimeSeriesXlsx(timeSeries, timezone);
  const blob = new Blob([bytes.buffer as ArrayBuffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  downloadBlob(blob, buildXlsxFilename(timeSeries, prefix));
}
