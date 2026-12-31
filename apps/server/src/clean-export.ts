import { PDFDict, PDFDocument, PDFName, PDFRef } from 'pdf-lib';

const removeReferencedObject = (
  pdf: PDFDocument,
  object: ReturnType<PDFDocument['catalog']['get']>,
): void => {
  if (object instanceof PDFRef) pdf.context.delete(object);
};

const stripPdfMetadataDocument = async (pdf: PDFDocument): Promise<Uint8Array> => {
  const metadata = pdf.catalog.get(PDFName.of('Metadata'));
  removeReferencedObject(pdf, metadata);
  pdf.catalog.delete(PDFName.of('Metadata'));
  const info = pdf.context.trailerInfo.Info;
  if (info instanceof PDFRef) pdf.context.delete(info);
  delete pdf.context.trailerInfo.Info;
  return pdf.save({ useObjectStreams: false });
};

export const stripPdfMetadata = async (bytes: Uint8Array): Promise<Uint8Array> =>
  stripPdfMetadataDocument(await PDFDocument.load(bytes, { updateMetadata: false }));

const hasPdfSignature = (pdf: PDFDocument): boolean => {
  const byteRangeName = PDFName.of('ByteRange');
  const valueName = PDFName.of('V');
  for (const [, object] of pdf.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFDict)) continue;
    if (object.has(byteRangeName)) return true;
    const value = object.get(valueName);
    const signature = value instanceof PDFRef ? pdf.context.lookup(value) : value;
    if (signature instanceof PDFDict && signature.has(byteRangeName)) return true;
  }
  return false;
};

export const cleanExportBytes = async (
  bytes: Uint8Array,
  contentType: string,
): Promise<Uint8Array> => {
  if (contentType.trim().toLowerCase() !== 'application/pdf') return bytes;
  let pdf: PDFDocument;
  try {
    pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch {
    return bytes;
  }
  // Rewriting changes covered byte offsets, so signed PDFs must remain byte-identical.
  if (hasPdfSignature(pdf)) return bytes;
  return stripPdfMetadataDocument(pdf);
};
