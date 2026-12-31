import { PDFDocument, PDFName, PDFRef } from 'pdf-lib';

const removeReferencedObject = (
  pdf: PDFDocument,
  object: ReturnType<PDFDocument['catalog']['get']>,
): void => {
  if (object instanceof PDFRef) pdf.context.delete(object);
};

export const stripPdfMetadata = async (bytes: Uint8Array): Promise<Uint8Array> => {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  const metadata = pdf.catalog.get(PDFName.of('Metadata'));
  removeReferencedObject(pdf, metadata);
  pdf.catalog.delete(PDFName.of('Metadata'));
  const info = pdf.context.trailerInfo.Info;
  if (info instanceof PDFRef) pdf.context.delete(info);
  delete pdf.context.trailerInfo.Info;
  return pdf.save({ useObjectStreams: false });
};

const hasPdfSignature = (bytes: Uint8Array): boolean =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).includes('/ByteRange');

export const cleanExportBytes = async (
  bytes: Uint8Array,
  contentType: string,
): Promise<Uint8Array> => {
  if (contentType.trim().toLowerCase() !== 'application/pdf') return bytes;
  // WHY: a PDF signature covers exact byte offsets, so rewriting the file to
  // drop its metadata would invalidate the seal the recipient has to verify.
  if (hasPdfSignature(bytes)) return bytes;
  try {
    return await stripPdfMetadata(bytes);
  } catch {
    // WHY: pdf-lib rejects encrypted and damaged files; the owner must still be
    // able to export them, alone or next to the other files of an archive.
    return bytes;
  }
};
