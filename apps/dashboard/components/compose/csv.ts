// Tiny streaming-friendly CSV parser. We deliberately don't pull in
// PapaParse — bulk send caps at 10k rows per upload and the parsing
// surface we need is small: RFC-4180 quoted fields with embedded commas
// and newlines, double-quote escaping, no header rewrites.
//
// Returns rows as Record<header, string>. Empty trailing lines are
// skipped. Preserves whitespace in cells unless they're quoted-empty.

export interface ParsedCsv {
  headers: string[];
  rows: Array<Record<string, string>>;
  warnings: string[];
}

export function parseCsv(text: string): ParsedCsv {
  const warnings: string[] = [];
  const lines = splitCsvLines(text);
  if (lines.length === 0) {
    return { headers: [], rows: [], warnings: ['empty file'] };
  }
  const headers = parseLine(lines[0]).map((h) => h.trim());
  if (headers.some((h) => h === '')) {
    warnings.push('one or more headers are empty — those columns will be skipped');
  }
  const rows: Array<Record<string, string>> = [];
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '') continue;
    const cells = parseLine(lines[i]);
    if (cells.length !== headers.length) {
      warnings.push(`row ${i + 1}: expected ${headers.length} columns, got ${cells.length} (skipped)`);
      continue;
    }
    const row: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const h = headers[c];
      if (!h) continue;
      row[h] = cells[c];
    }
    rows.push(row);
  }
  return { headers, rows, warnings };
}

// Split into lines while respecting embedded newlines in quoted fields.
function splitCsvLines(text: string): string[] {
  const lines: string[] = [];
  let buf = '';
  let inQuote = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      // Toggle quote unless we're seeing an escaped quote-pair.
      if (inQuote && text[i + 1] === '"') {
        buf += '""';
        i++;
        continue;
      }
      inQuote = !inQuote;
      buf += ch;
      continue;
    }
    if ((ch === '\n' || ch === '\r') && !inQuote) {
      // Normalise CRLF to a single break.
      if (ch === '\r' && text[i + 1] === '\n') i++;
      lines.push(buf);
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.length > 0) lines.push(buf);
  return lines;
}

function parseLine(line: string): string[] {
  const out: string[] = [];
  let buf = '';
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuote && line[i + 1] === '"') {
        buf += '"';
        i++;
        continue;
      }
      inQuote = !inQuote;
      continue;
    }
    if (ch === ',' && !inQuote) {
      out.push(buf);
      buf = '';
      continue;
    }
    buf += ch;
  }
  out.push(buf);
  return out;
}
