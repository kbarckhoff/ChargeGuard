// Text-file imports: tab, pipe, comma, semicolon and fixed-width layouts read
// into the same header-keyed records as CSV, codes kept as text.
import { parseTextTable, detectLayout } from "@/lib/text-table";
import { csvTable } from "@/lib/converge-inputs-parser";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, got?: unknown) => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (got === undefined ? "" : "  got=" + JSON.stringify(got).slice(0, 300))); }
};

const tab = "Charge Code\tDescription\tRev Code\tHCPCS\tPrice\n0010045\tCBC W/DIFF\t0300\t85025\t45.00\n0010046\tBMP\t0301\t80048\t60.00\n";
const t = parseTextTable(tab);
check("tab-delimited: layout, headers, leading zeros kept", t.layout === "tab" && t.fields.join("|") === "Charge Code|Description|Rev Code|HCPCS|Price" && t.rows[0]["Charge Code"] === "0010045" && t.rows[0]["Rev Code"] === "0300", t);

const pipe = "CODE|DESC|REV|CPT|PRICE\n100|CHEST XRAY, 2 VIEWS|0320|71046|250.00\n101|MRI BRAIN|0610|70551|2,400.00\n";
const p = parseTextTable(pipe);
check("pipe-delimited: comma inside a value stays in the value", p.layout === "pipe" && p.rows[0].DESC === "CHEST XRAY, 2 VIEWS" && p.rows[1].PRICE === "2,400.00", p);

const comma = 'Code,Description,Price\n"0450","ER VISIT, LEVEL 3",500\n0451,ER VISIT LEVEL 4,800\n';
const c = parseTextTable(comma);
check("comma-delimited with quotes", c.layout === "comma" && c.rows[0].Code === "0450" && c.rows[0].Description === "ER VISIT, LEVEL 3", c);

const fixed = [
  "CHGCODE  DESCRIPTION             REV   HCPCS  PRICE",
  "0010045  CBC W/DIFF              0300  85025  45.00",
  "0010046  BASIC METABOLIC PANEL   0301  80048  60.00",
  "0020001  CHEST XRAY 2V           0320  71046  250.00",
].join("\n");
const f = parseTextTable(fixed);
check("fixed-width: columns found from the spacing", f.layout === "fixed" && f.fields.join("|") === "CHGCODE|DESCRIPTION|REV|HCPCS|PRICE" && f.rows[1].DESCRIPTION === "BASIC METABOLIC PANEL" && f.rows[2].PRICE === "250.00" && f.rows[0].CHGCODE === "0010045", f);

const semi = "Code;Desc;Price\n1;A;2\n3;B;4\n";
check("semicolon-delimited", parseTextTable(semi).layout === "semicolon" && parseTextTable(semi).rows[1].Desc === "B");

check("blank and repeated headers get names", parseTextTable("Code\t\tCode\n1\t2\t3\n").fields.join("|") === "Code|Column 2|Code 2");
check("blank lines and BOM ignored", parseTextTable("﻿a\tb\n\n1\t2\n\n").rows.length === 1);
{
  const inch = ["Code|Description|Price", '1001|CATH 12" FOLEY|45.00', '1002|TUBE 6" SUCTION|12.50', "1003|GAUZE 4X4|1.00"].join("\n");
  const t = parseTextTable(inch);
  check("pipe file with inch marks stays pipe-delimited", t.layout === "pipe" && t.rows.length === 3 && t.rows[0]["Description"] === 'CATH 12" FOLEY' && t.rows[0]["Price"] === "45.00", t);
}
check("detectLayout prefers the consistent delimiter", detectLayout(["a,b\tc\td", "1,2\t3\t4"]) === "tab");

const ct = csvTable("Claim\tHCPCS\tUnits\nC1\t99283\t1\nC2\t71046\t2\n");
check("claims / item master / GL importer reads a tab-delimited text file", ct.headers.join("|") === "Claim|HCPCS|Units" && ct.rows[1][1] === "71046" && ct.lineNos[1] === 3, ct);

console.log(`\n--------------------------------------------------------\nPASS ${pass}   FAIL ${fail}\n--------------------------------------------------------`);
if (fail) process.exitCode = 1;
