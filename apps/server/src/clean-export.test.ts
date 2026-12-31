import { PDFDict, PDFDocument, PDFName } from 'pdf-lib';
import { describe, expect, it } from 'vitest';

import { generateSealCertificate } from '#adapters/pdf-seal/certificate.js';
import { createSignPdfSeal } from '#adapters/pdf-seal/signpdf.js';
import { verifyPdfSeal } from '#adapters/pdf-seal/verify.js';

import { cleanExportBytes, stripPdfMetadata } from './clean-export.js';

const metadataFixture = async (
  title = 'Sensitive title',
  metadataMarker = '',
): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  pdf.setTitle(title);
  pdf.setAuthor('Sensitive author');
  pdf.setCreationDate(new Date('2024-01-02T03:04:05.000Z'));
  const xmp = pdf.context.stream(
    `<?xpacket begin="﻿"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><xmp:CreateDate>2024-01-02T03:04:05Z</xmp:CreateDate>${metadataMarker}</x:xmpmeta><?xpacket end="w"?>`,
    { Type: 'Metadata', Subtype: 'XML' },
  );
  pdf.catalog.set(PDFName.of('Metadata'), pdf.context.register(xmp));
  return pdf.save();
};

const sealedFixture = async (): Promise<Uint8Array> => {
  const certificate = generateSealCertificate();
  const adapter = createSignPdfSeal({
    kind: 'pem',
    certificate: certificate.certificatePem,
    privateKey: certificate.privateKeyPem,
  });
  if (!adapter.configured) throw new Error('Fixture seal adapter is not configured');
  const sealed = await adapter.seal({
    bytes: await metadataFixture(),
    signingTime: new Date('2026-08-09T14:15:16.000Z'),
    contributorNames: ['Anna Example'],
  });
  if (sealed.kind !== 'sealed') throw new Error(sealed.reason);
  return sealed.bytes;
};

const escapedByteRangeName = (bytes: Uint8Array): Uint8Array =>
  new Uint8Array(
    Buffer.from(
      Buffer.from(bytes).toString('latin1').replaceAll('/ByteRange', '/Byte#52ange'),
      'latin1',
    ),
  );

const encryptedFixture = async (): Promise<Uint8Array> => {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const encryption = PDFDict.withContext(pdf.context);
  encryption.set(PDFName.of('Filter'), PDFName.of('Standard'));
  pdf.context.trailerInfo.Encrypt = pdf.context.register(encryption);
  return pdf.save();
};

describe('clean export bytes', () => {
  it('removes PDF Info and XMP metadata', async () => {
    const stripped = await stripPdfMetadata(await metadataFixture());
    const parsed = await PDFDocument.load(stripped, { updateMetadata: false });
    expect(parsed.context.trailerInfo.Info).toBeUndefined();
    expect(parsed.catalog.get(PDFName.of('Metadata'))).toBeUndefined();
    expect(parsed.getTitle()).toBeUndefined();
    expect(parsed.getAuthor()).toBeUndefined();
    expect(parsed.getCreationDate()).toBeUndefined();
    expect(new TextDecoder().decode(stripped)).not.toContain('2024-01-02T03:04:05Z');
  });

  it('passes non-PDF bytes through unchanged', async () => {
    const image = new Uint8Array([1, 2, 3]);
    await expect(cleanExportBytes(image, 'image/jpeg')).resolves.toBe(image);
  });

  it('recognizes a normalized PDF content type', async () => {
    const cleaned = await cleanExportBytes(await metadataFixture(), ' Application/PDF ');
    const parsed = await PDFDocument.load(cleaned, { updateMetadata: false });
    expect(parsed.context.trailerInfo.Info).toBeUndefined();
  });

  it('cleans an unsigned PDF whose metadata contains the ByteRange name', async () => {
    const cleaned = await cleanExportBytes(
      await metadataFixture('Sensitive title', '/ByteRange'),
      'application/pdf',
    );
    const parsed = await PDFDocument.load(cleaned, { updateMetadata: false });
    expect(parsed.getTitle()).toBeUndefined();
  });

  it('keeps a signed PDF with an escaped ByteRange name byte-identical', async () => {
    const escaped = escapedByteRangeName(await sealedFixture());
    await expect(cleanExportBytes(escaped, 'application/pdf')).resolves.toBe(escaped);
  });

  it('returns an encrypted PDF byte-identically', async () => {
    const encrypted = await encryptedFixture();
    await expect(cleanExportBytes(encrypted, 'application/pdf')).resolves.toBe(encrypted);
  });

  it('keeps the organization seal of a sealed PDF verifiable', async () => {
    const exported = await cleanExportBytes(await sealedFixture(), 'application/pdf');
    expect(verifyPdfSeal(exported)).toMatchObject({
      byteRangeValid: true,
      digestValid: true,
      signatureValid: true,
      integrity: true,
    });
  });

  it('exports a PDF that cannot be parsed unchanged', async () => {
    const damaged = new TextEncoder().encode('not a pdf');
    await expect(cleanExportBytes(damaged, 'application/pdf')).resolves.toBe(damaged);
  });
});
