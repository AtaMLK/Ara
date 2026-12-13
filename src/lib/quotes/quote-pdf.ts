import path from 'node:path';
import PDFDocument from 'pdfkit';

export type QuotePdfLine = { product: string; model?: string | null; quantity: number; unitPrice: number; total: number; delivery?: string | null };

export function buildQuotePdf(input: {
  reference: string;
  customer: string;
  currency: string;
  preparedAt: string;
  validUntil: string | null;
  lines: QuotePdfLine[];
}) {
  return new Promise<Buffer>((resolve, reject) => {
    const date = new Date(input.preparedAt);
    const document = new PDFDocument({
      size: 'A4',
      margin: 44,
      bufferPages: true,
      info: { Title: 'Quotation ' + input.reference, Author: 'Purchase Department', CreationDate: date, ModDate: date },
    });
    const chunks: Buffer[] = [];
    document.on('data', (bytes: Buffer) => chunks.push(bytes));
    document.on('error', reject);
    document.on('end', () => resolve(Buffer.concat(chunks)));
    const font = path.join(process.cwd(), 'src/lib/quotes/fonts/DejaVuSans-Quote.ttf');
    document.font(font);

    const left = 44;
    const right = document.page.width - left;
    const width = right - left;
    const money = (amount: number) => new Intl.NumberFormat('en-GB', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
    const dateLabel = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'Europe/Istanbul' }).format(date);

    function header(first: boolean) {
      document.fillColor('#23485d').fontSize(11).text('ARYA AUTOMATION', left, 44, { width });
      document.fillColor('#17232d').fontSize(first ? 24 : 16).text('Quotation', left, 65, { width });
      document.fontSize(10).fillColor('#39536a').text(input.reference, left, document.y, { width });
      if (first) {
        document.moveDown(0.7).fontSize(11).fillColor('#17232d').text(input.customer, { width });
        document.fontSize(9).fillColor('#39536a').text('Prepared ' + dateLabel + (input.validUntil ? '  ·  Valid until ' + input.validUntil : ''), { width });
      }
      document.moveDown(1.4);
      const y = document.y;
      document.roundedRect(left, y, width, 26, 4).fill('#edf3f6');
      document.fillColor('#23485d').fontSize(9);
      document.text('Product / model', left + 10, y + 8, { width: 235 });
      document.text('Qty', left + 255, y + 8, { width: 40, align: 'right' });
      document.text('Unit price', left + 300, y + 8, { width: 83, align: 'right' });
      document.text('Total (' + input.currency + ')', left + 390, y + 8, { width: width - 400, align: 'right' });
      document.y = y + 34;
    }

    header(true);
    for (const line of input.lines) {
      const label = [line.product, line.model && !line.product.includes(line.model) ? line.model : ''].filter(Boolean).join('\n').slice(0, 900);
      const terms = line.delivery?.slice(0, 1200);
      document.fontSize(10);
      const height = document.heightOfString(label, { width: 235 }) + 15
        + (terms ? document.fontSize(9).heightOfString(terms, { width: width - 20 }) + 8 : 0);
      if (document.y + height + 72 > document.page.height) {
        document.addPage();
        header(false);
      }
      const y = document.y;
      document.fillColor('#17232d').fontSize(10).text(label, left + 10, y, { width: 235 });
      const labelBottom = document.y;
      document.text(String(line.quantity), left + 255, y, { width: 40, align: 'right' });
      document.text(money(line.unitPrice), left + 300, y, { width: 83, align: 'right' });
      document.text(money(line.total), left + 390, y, { width: width - 400, align: 'right' });
      if (terms) document.fillColor('#39536a').fontSize(9).text(terms, left + 10, labelBottom + 5, { width: width - 20 });
      document.moveTo(left, y + height - 5).lineTo(right, y + height - 5).strokeColor('#dce5ea').stroke();
      document.y = y + height;
    }

    if (document.y + 80 > document.page.height) {
      document.addPage();
      header(false);
    }
    const total = input.lines.reduce((sum, line) => sum + line.total, 0);
    document.moveDown(0.9).fontSize(13).fillColor('#23485d');
    document.text('Total   ' + money(total) + ' ' + input.currency, left, document.y, { width, align: 'right' });
    const pages = document.bufferedPageRange();
    for (let page = pages.start; page < pages.start + pages.count; page++) {
      document.switchToPage(page);
      document.fontSize(8).fillColor('#5b6d7b').text(String(page + 1) + ' / ' + pages.count, left, document.page.height - 55, {
        width, align: 'right', lineBreak: false,
      });
    }
    document.end();
  });
}
