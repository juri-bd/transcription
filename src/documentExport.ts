export async function createDocument(
  format: 'docx' | 'pdf',
  title: string | null,
  paragraphs: string[],
): Promise<Uint8Array> {
  const content = paragraphs.filter((text) => text.trim());

  if (format === 'docx') {
    const { Document, HeadingLevel, Packer, Paragraph, TextRun } = await import('docx');
    const document = new Document({
      styles: { default: { document: { run: { font: 'Arial', size: 22 } } } },
      sections: [{
        properties: {
          page: {
            size: { width: 11906, height: 16838 },
            margin: { top: 1080, right: 1080, bottom: 1080, left: 1080 },
          },
        },
        children: [
          ...(title ? [new Paragraph({ text: title, heading: HeadingLevel.TITLE })] : []),
          ...content.map((text) => new Paragraph({
            spacing: { after: 100 },
            children: text.split(/\r?\n/).map((line, index) => new TextRun({ text: line, break: index > 0 ? 1 : 0 })),
          })),
        ],
      }],
    });
    return new Uint8Array(await (await Packer.toBlob(document)).arrayBuffer());
  }

  const { default: pdfMake } = await import('pdfmake/build/pdfmake');
  const { default: fonts } = await import('pdfmake/build/vfs_fonts');
  pdfMake.addVirtualFileSystem(fonts);
  pdfMake.addFonts({
    Roboto: {
      normal: 'Roboto-Regular.ttf',
      bold: 'Roboto-Medium.ttf',
      italics: 'Roboto-Italic.ttf',
      bolditalics: 'Roboto-MediumItalic.ttf',
    },
  });
  const buffer = await pdfMake.createPdf({
    pageSize: 'A4',
    pageMargins: [48, 48, 48, 48],
    defaultStyle: { font: 'Roboto', fontSize: 11, lineHeight: 1.25 },
    content: [
      ...(title ? [{ text: title, fontSize: 20, bold: true, margin: [0, 0, 0, 16] as [number, number, number, number] }] : []),
      ...content.map((text) => ({ text, margin: [0, 0, 0, 5] as [number, number, number, number] })),
    ],
  }).getBuffer();
  return new Uint8Array(buffer);
}
