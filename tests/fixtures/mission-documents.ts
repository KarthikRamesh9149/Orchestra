import JSZip from "jszip";
import { PDFDocument, type PDFPage } from "pdf-lib";

const stamp = new Date("2025-01-01T00:00:00Z");
async function makePdf(render: (document: PDFDocument, page: PDFPage) => void | Promise<void>) {
  const document = await PDFDocument.create();
  document.setCreationDate(stamp);
  document.setModificationDate(stamp);
  await render(document, document.addPage([612, 792]));
  return Buffer.from(await document.save());
}

async function drawing(document: PDFDocument, page: PDFPage) {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==", "base64");
  const image = await document.embedPng(png);
  page.drawImage(image, { x: 64, y: 300, width: 450, height: 220 });
}

export const left = [
  "Procurement validates the supplier name.",
  "Analysts compare three written quotes.",
  "Reviewers verify the insurance policy.",
  "Finance releases the first payment."
];
export const right = [
  "Support handles the weekend rota.",
  "Operators watch the incident channel.",
  "Supervisors rotate the primary contact.",
  "Managers audit the response time."
];

function packageXml(entries: Record<string, string>) {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(entries)) zip.file(name, content, { date: stamp, createFolders: false });
  return zip.generateAsync({ type: "nodebuffer", compression: "STORE" });
}

function word() {
  const rels = "http://schemas.openxmlformats.org/package/2006/relationships";
  const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const p = (text: string, style?: string) => '<w:p>' + (style ? '<w:pPr><w:pStyle w:val="' + style + '"/></w:pPr>' : "")
    + '<w:r><w:t>' + text + '</w:t></w:r></w:p>';
  const tr = (a: string, b: string) => '<w:tr><w:tc>' + p(a) + '</w:tc><w:tc>' + p(b) + '</w:tc></w:tr>';
  return packageXml({
    "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
    "_rels/.rels": '<Relationships xmlns="' + rels + '"><Relationship Id="rId1" Type="' + office + '/officeDocument" Target="word/document.xml"/></Relationships>',
    "word/_rels/document.xml.rels": '<Relationships xmlns="' + rels + '"><Relationship Id="rId1" Type="' + office + '/styles" Target="styles.xml"/></Relationships>',
    "word/styles.xml": '<w:styles xmlns:w="' + ns + '">' + [1, 2].map(level =>
      '<w:style w:type="paragraph" w:styleId="Heading' + level + '"><w:name w:val="heading ' + level + '"/></w:style>').join("") + '</w:styles>',
    "word/document.xml": '<w:document xmlns:w="' + ns + '"><w:body>' +
      p("Procurement", "Heading1") + p("Required checks.") + p("Coverage", "Heading2") +
      '<w:tbl>' + tr("Region", "Units") + tr("Evergreen", "62") + '</w:tbl></w:body></w:document>'
  });
}

function xlsx() {
  return packageXml({
    "xl/workbook.xml": '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Suppliers" sheetId="1" r:id="r1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/worksheets/sheet1.xml": '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      '<row r="3"><c r="A3" t="inlineStr"><is><t>Region</t></is></c><c r="B3" t="inlineStr"><is><t>Office</t></is></c><c r="C3" t="inlineStr"><is><t>Count</t></is></c></row>' +
      '<row r="4"/><row r="9"><c r="A9" t="inlineStr"><is><t>East</t></is></c><c r="B9"/><c r="C9"><v>417</v></c></row>' +
      '<row r="14"><c r="A14" t="inlineStr"><is><t>West</t></is></c><c r="D14"><v>506</v></c></row>' +
      '</sheetData></worksheet>'
  });
}

export const markdown = [
  "Procurement", "===========", "Guide.", "#### Quotes", "Include three estimates.",
  "#### Supplier", "Owner is assigned.", "    # an indented code comment", "~~~js", "# a fenced code comment", "~~~",
  "Coverage", "--------", "Insurance must be current."
].join("\n");

export async function syntheticDocuments() {
  return {
    columns: await makePdf((_, page) => {
      page.drawText("Operating instructions", { x: 32, y: 750, size: 16 });
      for (let i = 0; i < left.length; i++) {
        page.drawText(left[i], { x: 32, y: 705 - 18 * i, size: 11 });
        page.drawText(right[i], { x: 332, y: 705 - 18 * i, size: 11 });
      }
    }),
    tables: await makePdf((_, page) => {
      const rows = [["Region", "Count", "Rate"], ["West", "102", "30%"], ["North", "24", "10%"],
        ["South", "83", "21%"], ["Reserve", "230"], ["Renewal", "713"], ["Credit", "809"], ["Net", "310"]];
      rows.forEach((cells, index) => cells.forEach((cell, c) => page.drawText(cell,
        { x: (cells.length === 3 ? [32, 230, 420] : [32, 332])[c], y: 720 - index * 21, size: 11 })));
    }),
    pages: await makePdf(async (document, page) => {
      page.drawText("Earlier allocation was 40.", { x: 32, y: 720, size: 11 });
      document.addPage();
      document.addPage().drawText("Approved allocation is 15.", { x: 32, y: 720, size: 11 });
      await drawing(document, document.addPage());
    }),
    image: await makePdf(drawing),
    docx: await word(),
    xlsx: await xlsx(),
    csv: Buffer.from('Location,Note,Value\r\nWest,"line one\r\nline two",602\r\n\r\nEast,Reviewed,313\r\n'),
    md: Buffer.from(markdown)
  };
}

export function longRecords() {
  const terms = [
    "ledger credit receipt billing transaction invoice account refund payment balance",
    "session access identity roles tenant privacy limits permission credentials membership",
    "analyst report owner filter dashboard query table trend cohort audit",
    "worker timeout cache polling retry event alert failure queue runtime"
  ];
  const rows = (count: number, generate: (index: number, words: string) => string) =>
    Array.from({ length: count }, (_, index) => {
      const vocabulary = terms[Math.floor(index / 7) % terms.length].split(" ");
      const words = Array.from({ length: 17 + (index * 37) % 83 }, (_, j) => vocabulary[(j + index) % vocabulary.length]).join(" ");
      return generate(index, words);
    });
  return {
    requirements: { records: rows(280, (n, words) => "Requirement-" + n + " " + words + " Complete-" + n + "."), join: "\n" },
    code: { records: rows(210, (n, words) => "Procedure-" + n + "\n~~~ts\n  const value = '" + words + "'\n~~~\nEnd-" + n), join: "\n\n" },
    spreadsheet: { records: rows(120, (n, words) => "Row " + (n + 1) + ": ID: " + n + " | Note: " + words + " | Receipt: R-" + n), join: "\n" },
    flat: { records: rows(135, (n, words) => "Paragraph-" + n + " " + words + " End-" + n), join: " " }
  };
}
