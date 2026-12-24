import {
  Document,
  HeadingLevel,
  ImageRun,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
} from 'docx';
import ExcelJS from 'exceljs';
import fs from 'node:fs/promises';
import path from 'node:path';

export function pdfFixture(
  texts = ['Gateway introduction', 'Rollback playbook'],
  nestedOutline = false,
) {
  const outline = 4 + texts.length * 2;
  const objects = [
    nestedOutline
      ? `<< /Type /Catalog /Pages 2 0 R /Outlines ${outline} 0 R >>`
      : '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count ' +
      texts.length +
      ' /Kids [' +
      texts.map((_, i) => 4 + i * 2 + ' 0 R').join(' ') +
      '] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (const [i, text] of texts.entries()) {
    const stream = 'BT /F1 20 Tf 40 500 Td (' + text + ') Tj ET\n';
    objects.push(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 580] /Resources << /Font << /F1 3 0 R >> >> /Contents ' +
        (5 + 2 * i) +
        ' 0 R >>',
      '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream',
    );
  }
  if (nestedOutline) {
    const parent = outline + 1,
      child = outline + 2;
    objects.push(
      `<< /Type /Outlines /First ${parent} 0 R /Last ${parent} 0 R /Count 2 >>`,
      `<< /Title (Operations) /Parent ${outline} 0 R /Dest [4 0 R /Fit] /First ${child} 0 R /Last ${child} 0 R /Count 1 >>`,
      `<< /Title (Recovery checklist) /Parent ${parent} 0 R /Dest [${outline - 2} 0 R /Fit] >>`,
    );
  }
  let result = '%PDF-1.4\n';
  const offsets: string[] = [];
  for (const [index, value] of objects.entries()) {
    offsets.push(String(result.length).padStart(10, '0') + ' 00000 n \n');
    result += index + 1 + ' 0 obj\n' + value + '\nendobj\n';
  }
  const pos = result.length;
  return Buffer.from(
    result +
      'xref\n0 ' +
      (objects.length + 1) +
      '\n0000000000 65535 f \n' +
      offsets.join('') +
      'trailer\n<< /Root 1 0 R /Size ' +
      (objects.length + 1) +
      ' >>\nstartxref\n' +
      pos +
      '\n%%EOF\n',
  );
}

export async function samples(dir: string) {
  await fs.mkdir(dir, { recursive: true });
  const book = new ExcelJS.Workbook();
  book.addWorksheet('部署').addRow(['组件', '版本']);
  const sheet = book.addWorksheet('资源池');
  sheet.addRow(['名称', '副本数']);
  sheet.addRow(['镜像仓库', { formula: '1+2', result: 3 }]);
  sheet.mergeCells('A3:B3');
  sheet.getCell('A3').value = '备用节点';
  await book.xlsx.writeFile(path.join(dir, '配置.xlsx'));
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgqPr/HwAEcAJ5Qhlc0gAAAABJRU5ErkJggg==',
    'base64',
  );
  const word = new Document({
    sections: [
      {
        children: [
          new Paragraph({ heading: HeadingLevel.HEADING_1, text: '主备切换' }),
          new Paragraph('先停止写入。'),
          new Paragraph({
            children: [
              new ImageRun({
                type: 'png',
                data: png,
                transformation: { width: 80, height: 6 },
              }),
            ],
          }),
          new Table({
            rows: ['检查项', '队列积压'].map(
              (text) =>
                new TableRow({ children: [new TableCell({ children: [new Paragraph(text)] })] }),
            ),
          }),
          new Paragraph({
            heading: HeadingLevel.HEADING_2,
            pageBreakBefore: true,
            text: '恢复检查',
          }),
          new Paragraph('核对消息是否正常消费。'),
        ],
      },
    ],
  });
  await fs.writeFile(path.join(dir, '手册.docx'), await Packer.toBuffer(word));
  await fs.copyFile(
    path.resolve('tests/fixtures/knowledge/slides.pptx'),
    path.join(dir, '演示.pptx'),
  );
  await fs.writeFile(path.join(dir, '备份.pdf'), pdfFixture());
  await fs.writeFile(path.join(dir, '扫描件.pdf'), pdfFixture(['', '']));
  await fs.writeFile(path.join(dir, '交接.csv'), '账号,密码\nwork,fictional-test-marker');
  await fs.writeFile(path.join(dir, '老文档.doc'), 'historical placeholder');
  await fs.writeFile(path.join(dir, '坏文档.docx'), 'not a zip');
  await fs.writeFile(path.join(dir, '笔记.md'), '## 诊断\n\n先检查请求时延。');
  await fs.writeFile(path.join(dir, '图片.png'), png);
}
