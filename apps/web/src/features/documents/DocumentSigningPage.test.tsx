import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useParams,
} from '@tanstack/react-router';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { padSessionRequestInputSchema } from '#core/domain/index.js';

import { appNoticeStore } from '../../lib/app-notice.js';
import { renderWithProviders } from '../../test/render.js';
import { server } from '../../test/server.js';
import { DocumentSigningPage } from './DocumentSigningPage.js';
import { documentSigningSearchSchema, documentsSearchSchema } from './documents.logic.js';
import {
  loadSourcePdf,
  renderSourcePage,
  type SigningStampWithMetrics,
} from './signing-pdf.js';
import type { SignersBoxModel } from './signers-box.js';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const SOURCE_ID = '22222222-2222-4222-8222-222222222222';
const SHARED_SESSION_ID = '55555555-5555-4555-8555-555555555555';

const makePrivateSubmittedStrokes = (requestId: string) => ({
  requestId,
  inkColor: 'black' as const,
  sourceSize: { width: 834, height: 620 },
  contributedBy: { accountId: 'user-pad', label: 'Pad User' },
  strokes: [
    {
      points: [
        { x: 0.2, y: 0.4, pressure: 0.5 },
        { x: 0.8, y: 0.6, pressure: 0.5 },
      ],
    },
  ],
});

const REMOTE_PAD_REQUEST_TARGETS_STORAGE_KEY = 'docu-signer.pad-request-targets';
const padRequestId = '66666666-6666-4666-8666-666666666666';

const installPrivatePad = () => {
  const state: {
    requestId: string | null;
    strokes: ReturnType<typeof makePrivateSubmittedStrokes> | null;
    polls: number;
    consumes: number;
  } = { requestId: null, strokes: null, polls: 0, consumes: 0 };
  server.use(
    http.get('/api/pad-sessions/active', () => {
      state.polls += 1;
      return HttpResponse.json({
        ok: true,
        data: {
          session: {
            id: SHARED_SESSION_ID,
            tenantId: 'tenant-1',
            createdBy: 'user-owner',
            mode: 'private',
            status: 'active',
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 14_400_000).toISOString(),
            lastPolledAt: new Date().toISOString(),
            currentRequest: state.requestId
              ? { requestId: state.requestId, documentTitle: document.title }
              : null,
          },
        },
      });
    }),
    http.post('/api/pad-sessions/:sessionId/request', () => {
      state.requestId = padRequestId;
      return HttpResponse.json({
        ok: true,
        data: { request: { requestId: padRequestId, documentTitle: document.title } },
      });
    }),
    http.post('/api/pad-sessions/:sessionId/consume', () => {
      state.consumes += 1;
      const submittedStrokes = state.strokes;
      if (submittedStrokes) state.requestId = null;
      state.strokes = null;
      return HttpResponse.json({
        ok: true,
        data: { submittedStrokes, lastPolledAt: new Date().toISOString() },
      });
    }),
  );
  return state;
};

const queuedPadSubmission = {
  id: '88888888-8888-4888-8888-888888888888',
  requestId: null,
  document: { key: `${DOCUMENT_ID}:${SOURCE_ID}`, title: 'Umowa do podpisu' },
  inkColor: 'black' as const,
  sourceSize: { width: 834, height: 620 },
  contributedBy: { accountId: 'user-weronika', label: 'Weronika' },
  strokes: [
    {
      points: [
        { x: 0.2, y: 0.4, pressure: 0.5 },
        { x: 0.8, y: 0.6, pressure: 0.5 },
      ],
    },
  ],
  createdAt: '2026-08-09T10:00:00.000Z',
};

const installSharedTrayHandlers = (placementGate?: Promise<void>) => {
  let submissions = [queuedPadSubmission];
  const createdAt = new Date().toISOString();
  server.use(
    http.get('/api/pad-sessions/active', () => {
      const lastPolledAt = new Date().toISOString();
      return HttpResponse.json({
        ok: true,
        data: {
          session: {
            id: SHARED_SESSION_ID,
            tenantId: 'tenant-1',
            createdBy: 'user-owner',
            mode: 'shared',
            status: 'active',
            createdAt,
            expiresAt: new Date(Date.now() + 14_400_000).toISOString(),
            lastPolledAt,
            currentRequest: null,
            currentDocument: queuedPadSubmission.document,
          },
        },
      });
    }),
    http.post('/api/pad-sessions/:sessionId/document', () =>
      HttpResponse.json({ ok: true, data: { document: queuedPadSubmission.document } }),
    ),
    http.post('/api/pad-sessions/:sessionId/consume', () => {
      const lastPolledAt = new Date().toISOString();
      return HttpResponse.json({
        ok: true,
        data: {
          submittedStrokes: null,
          lastPolledAt,
          participants: [
            {
              accountId: 'user-weronika',
              label: 'Weronika',
              lastPolledAt,
            },
          ],
          submissions,
        },
      });
    }),
    http.post(
      '/api/pad-sessions/:sessionId/submissions/:submissionId/consume',
      async () => {
        submissions = [];
        await placementGate;
        return HttpResponse.json({
          ok: true,
          data: { submission: queuedPadSubmission },
        });
      },
    ),
  );
};

const pdfMocks = vi.hoisted(() => ({
  flatten: vi.fn<
    (
      sourceBytes: Uint8Array,
      stamps: readonly SigningStampWithMetrics[],
      signersBox?: SignersBoxModel,
    ) => Promise<Uint8Array>
  >(async () => {
    const bytes = new Uint8Array(2048).fill(7);
    bytes.set([37, 80, 68, 70]);
    return bytes;
  }),
  destroy: vi.fn(async () => undefined),
}));

vi.mock('./signing-pdf.js', () => ({
  loadSourcePdf: vi.fn(async () => ({
    document: {},
    numPages: 2,
    destroy: pdfMocks.destroy,
  })),
  renderSourcePage: vi.fn(async (_pdf, _pageNumber, canvas: HTMLCanvasElement) => {
    canvas.width = 400;
    canvas.height = 600;
    return {
      cssWidth: 200,
      cssHeight: 300,
      backingWidth: 400,
      backingHeight: 600,
      devicePixelRatio: 2,
      viewportTransform: [1, 0, 0, -1, 0, 300] as const,
    };
  }),
  sourcePageMetrics: vi.fn(async () => ({
    cssWidth: 200,
    cssHeight: 300,
    backingWidth: 400,
    backingHeight: 600,
    devicePixelRatio: 2,
    viewportTransform: [1, 0, 0, -1, 0, 300] as const,
  })),
  flattenSignedPdf: pdfMocks.flatten,
}));

const sourceFile = {
  id: SOURCE_ID,
  documentId: DOCUMENT_ID,
  role: 'source',
  fileName: 'oryginal.pdf',
  contentType: 'application/pdf',
  sizeBytes: 512,
  storageKey: 'source-key',
  createdAt: '2026-08-01T10:00:00.000Z',
};

const document = {
  id: DOCUMENT_ID,
  tenantId: 'tenant-1',
  title: 'Umowa do podpisu',
  docType: 'umowa-uod',
  documentDate: '2026-08-01',
  periodStart: null,
  periodEnd: null,
  person: 'Anna Nowak',
  tags: [],
  createdAt: '2026-08-01T10:00:00.000Z',
  updatedAt: '2026-08-01T10:00:00.000Z',
  files: [sourceFile],
};

const installEmptySharedPadHandlers = () => {
  server.use(
    http.post('/api/pad-sessions/:sessionId/document', () =>
      HttpResponse.json({
        ok: true,
        data: {
          document: { key: `${DOCUMENT_ID}:${SOURCE_ID}`, title: document.title },
        },
      }),
    ),
    http.post('/api/pad-sessions/:sessionId/consume', () =>
      HttpResponse.json({
        ok: true,
        data: {
          submittedStrokes: null,
          lastPolledAt: null,
          participants: [],
          submissions: [],
        },
      }),
    ),
  );
};

const renderPage = async (
  initialEntry = `/app/documents/${DOCUMENT_ID}/sign/${SOURCE_ID}`,
) => {
  const root = createRootRoute();
  const SigningRouteComponent = () => {
    const params = useParams({ from: '/app/documents/$id/sign/$fileId' });
    return <DocumentSigningPage documentId={params.id} fileId={params.fileId} />;
  };
  const signing = createRoute({
    getParentRoute: () => root,
    path: '/app/documents/$id/sign/$fileId',
    validateSearch: documentSigningSearchSchema,
    component: SigningRouteComponent,
  });
  const detail = createRoute({
    getParentRoute: () => root,
    path: '/app/documents/$id',
    validateSearch: documentsSearchSchema,
    component: () => <p>Szczegóły dokumentu</p>,
  });
  const list = createRoute({
    getParentRoute: () => root,
    path: '/app/documents',
    validateSearch: documentsSearchSchema,
    component: () => <p>Lista dokumentów</p>,
  });
  const router = createRouter({
    routeTree: root.addChildren([signing, detail, list]),
    history: createMemoryHistory({
      initialEntries: [initialEntry],
    }),
  });
  await router.load();
  return { router, ...renderWithProviders(<RouterProvider router={router} />) };
};

const installReadHandlers = () => {
  server.use(
    http.get(`/api/documents/${DOCUMENT_ID}`, () =>
      HttpResponse.json({ ok: true, data: { document } }),
    ),
    http.get(
      `/api/documents/${DOCUMENT_ID}/files/${SOURCE_ID}/content`,
      () =>
        new HttpResponse(new Uint8Array([37, 80, 68, 70]), {
          headers: { 'content-type': 'application/pdf' },
        }),
    ),
  );
};

const installUploadHandlers = () => {
  server.use(
    http.post(
      `/api/documents/${DOCUMENT_ID}/files/upload-request`,
      () =>
        HttpResponse.json({
          ok: true,
          data: {
            upload: {
              kind: 'server',
              key: 'signed-key',
            },
          },
        }),
    ),
    http.post(`/api/documents/${DOCUMENT_ID}/files/upload`, () =>
      HttpResponse.json({
        ok: true,
        data: {
          file: {
            ...sourceFile,
            id: '44444444-4444-4444-8444-444444444444',
            role: 'signed-digital',
            fileName: 'oryginal-podpisany.pdf',
            sizeBytes: 2048,
            storageKey: 'signed-key',
          },
        },
      }),
    ),
  );
};

beforeEach(() => {
  window.sessionStorage.removeItem(REMOTE_PAD_REQUEST_TARGETS_STORAGE_KEY);
  pdfMocks.flatten.mockClear();
  pdfMocks.destroy.mockClear();
  vi.mocked(loadSourcePdf).mockClear();
  vi.mocked(renderSourcePage).mockClear();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 200, 300),
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 640, 480),
  );
  Object.defineProperty(HTMLCanvasElement.prototype, 'setPointerCapture', {
    configurable: true,
    value: vi.fn(),
  });
  Object.defineProperty(HTMLCanvasElement.prototype, 'hasPointerCapture', {
    configurable: true,
    value: vi.fn(() => true),
  });
  Object.defineProperty(HTMLCanvasElement.prototype, 'releasePointerCapture', {
    configurable: true,
    value: vi.fn(),
  });
  installReadHandlers();
});

const enabledButton = async (name: string) => {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
};

class RecordingCanvasContext {
  fillStyle = '';
  strokeStyle = '';
  lineWidth = 1;
  readonly fillStyles: string[] = [];
  readonly strokeStyles: string[] = [];
  readonly clearRect = vi.fn();
  readonly beginPath = vi.fn();
  readonly moveTo = vi.fn();
  readonly quadraticCurveTo = vi.fn();
  readonly closePath = vi.fn();
  readonly fill = vi.fn(() => {
    this.fillStyles.push(this.fillStyle);
  });
  readonly stroke = vi.fn(() => {
    this.strokeStyles.push(this.strokeStyle);
  });
  readonly save = vi.fn();
  readonly restore = vi.fn();
  readonly setLineDash = vi.fn();
  readonly strokeRect = vi.fn();
}

const installRecordingCanvasContext = () => {
  const context = new RecordingCanvasContext();
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => context,
  });
  return context;
};

const signingCanvas = async () => {
  const canvas = await screen.findByRole('application', {
    name: 'Powierzchnia do rysowania podpisu',
  });
  await waitFor(() => {
    expect(canvas).toHaveAttribute('aria-busy', 'false');
    expect(canvas).toHaveAttribute('width', '400');
    expect(screen.queryByLabelText('Renderowanie strony PDF')).not.toBeInTheDocument();
  });
  return canvas;
};

const drawStroke = async (options: {
  cancel?: boolean;
  pointerId?: number;
  pointerType?: string;
} = {}) => {
  const canvas = await signingCanvas();
  const pointerId = options.pointerId ?? 8;
  const pointerType = options.pointerType ?? 'pen';
  fireEvent.pointerDown(canvas, {
    pointerId,
    pointerType,
    clientX: 20,
    clientY: 30,
    pressure: 0.25,
  });
  expect(canvas.setPointerCapture).toHaveBeenCalledWith(pointerId);
  fireEvent.pointerMove(canvas, {
    pointerId,
    pointerType,
    clientX: 80,
    clientY: 90,
    pressure: 0.75,
  });
  const finish = new PointerEvent(options.cancel ? 'pointercancel' : 'pointerup', {
    pointerId,
    pointerType,
    clientX: 80,
    clientY: 90,
    pressure: 0,
    bubbles: true,
  });
  fireEvent(canvas, finish);
};

const signaturePadCanvas = async () =>
  screen.findByRole('application', {
    name: 'Powierzchnia do złożenia podpisu',
  });

const drawSignaturePadStroke = async (options: {
  height?: number;
  pointerId: number;
  pointerType: string;
  width?: number;
}) => {
  const canvas = await signaturePadCanvas();
  fireEvent.pointerDown(canvas, {
    pointerId: options.pointerId,
    pointerType: options.pointerType,
    clientX: 20,
    clientY: 30,
    pressure: 0.35,
    width: options.width,
    height: options.height,
  });
  expect(canvas.setPointerCapture).toHaveBeenCalledWith(options.pointerId);
  fireEvent.pointerMove(canvas, {
    pointerId: options.pointerId,
    pointerType: options.pointerType,
    clientX: 80,
    clientY: 90,
    pressure: 0.85,
    width: options.width,
    height: options.height,
  });
  fireEvent(
    canvas,
    new PointerEvent('pointerup', {
      pointerId: options.pointerId,
      pointerType: options.pointerType,
      bubbles: true,
    }),
  );
};

const pointerEventWithCoalesced = (
  type: string,
  init: PointerEventInit,
  coalesced: ReadonlyArray<{
    clientX: number;
    clientY: number;
    pressure: number;
  }>,
) => {
  const event = new PointerEvent(type, { ...init, bubbles: true });
  Object.defineProperty(event, 'getCoalescedEvents', {
    configurable: true,
    value: () => coalesced,
  });
  return event;
};

const pointerEventAt = (
  type: string,
  init: PointerEventInit,
  timeStamp: number,
) => {
  const event = new PointerEvent(type, { ...init, bubbles: true });
  Object.defineProperty(event, 'timeStamp', {
    configurable: true,
    value: timeStamp,
  });
  return event;
};

describe('DocumentSigningPage', () => {
  it('blocks signing while the document has a pending source update', async () => {
    server.use(
      http.get(`/api/documents/${DOCUMENT_ID}/source-update-request`, () =>
        HttpResponse.json({
          ok: true,
          data: {
            request: {
              id: '66666666-6666-4666-8666-666666666666',
              tenantId: 'tenant-1',
              documentId: DOCUMENT_ID,
              requestedBy: 'user-owner',
              newSourceFileId: '77777777-7777-4777-8777-777777777777',
              mode: 'transfer',
              status: 'pending',
              approvals: [],
            },
          },
        }),
      ),
    );
    await renderPage();

    expect(
      await screen.findByText(/Podpisywanie jest zablokowane/u),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Złóż podpis' })).not.toBeInTheDocument();
  });

  it('creates and closes a QR pad session from the signing toolbar', async () => {
    let closed = 0;
    installEmptySharedPadHandlers();
    server.use(
      http.post('/api/pad-sessions', () =>
        HttpResponse.json({
          ok: true,
          data: {
            secret: 'pad_secret',
            session: {
              id: '55555555-5555-4555-8555-555555555555',
              tenantId: 'tenant-1',
              createdBy: 'user-owner',
              mode: 'shared',
              status: 'active',
              createdAt: '2026-08-04T10:00:00.000Z',
              expiresAt: '2026-08-04T14:00:00.000Z',
              lastPolledAt: null,
              currentRequest: null,
            },
          },
        }),
      ),
      http.post('/api/pad-sessions/:sessionId/close', () => {
        closed += 1;
        return HttpResponse.json({ ok: true, data: { closed: true } });
      }),
    );

    await renderPage();
    expect(await screen.findByRole('button', { name: 'Pad QR' })).toBeVisible();
    expect(
      screen.queryByRole('button', {
        name: 'Automatycznie proś pad o podpis',
      }),
    ).not.toBeInTheDocument();
    fireEvent.click(await enabledButton('Pad QR'));

    expect(await screen.findByRole('dialog', { name: 'Pad QR' })).toBeVisible();
    expect(await screen.findByRole('img', { name: 'Kod QR pada podpisu' })).toBeVisible();
    expect(screen.getByText(/Zeskanuj kod/u)).toBeVisible();
    expect(screen.getByText('Pad: oczekuje')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Zakończ całą sesję' }));
    await waitFor(() => expect(closed).toBe(1));
  });

  it('upgrades a private active session before showing its QR code', async () => {
    let releaseDiscovery = () => {};
    const discoveryGate = new Promise<void>((resolve) => {
      releaseDiscovery = resolve;
    });
    let releaseShare = () => {};
    const shareGate = new Promise<void>((resolve) => {
      releaseShare = resolve;
    });
    let shareCalls = 0;
    let sessionMode: 'private' | 'shared' = 'private';
    installEmptySharedPadHandlers();
    server.use(
      http.get('/api/pad-sessions/active', async () => {
        await discoveryGate;
        return HttpResponse.json({
          ok: true,
          data: {
            session: {
              id: SHARED_SESSION_ID,
              tenantId: 'tenant-1',
              createdBy: 'user-owner',
              mode: sessionMode,
              status: 'active',
              createdAt: '2026-08-04T10:00:00.000Z',
              expiresAt: '2099-08-04T14:00:00.000Z',
              lastPolledAt: null,
              currentRequest: null,
              currentDocument: null,
            },
          },
        });
      }),
      http.post('/api/pad-sessions/:sessionId/share', async () => {
        shareCalls += 1;
        await shareGate;
        sessionMode = 'shared';
        return HttpResponse.json({
          ok: true,
          data: {
            session: {
              id: SHARED_SESSION_ID,
              tenantId: 'tenant-1',
              createdBy: 'user-owner',
              mode: 'shared',
              status: 'active',
              createdAt: '2026-08-04T10:00:00.000Z',
              expiresAt: '2099-08-04T14:00:00.000Z',
              lastPolledAt: null,
              currentRequest: null,
              currentDocument: null,
            },
          },
        });
      }),
    );

    await renderPage();
    const button = await screen.findByRole('button', { name: 'Pad QR' });
    expect(button).toBeDisabled();
    releaseDiscovery();
    fireEvent.click(await enabledButton('Pad QR'));

    expect(await screen.findByRole('dialog', { name: 'Pad QR' })).toBeVisible();
    await waitFor(() => expect(shareCalls).toBe(1));
    expect(await screen.findByLabelText('Tworzenie sesji pada')).toBeVisible();
    expect(screen.queryByRole('img', { name: 'Kod QR pada podpisu' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Zeskanuj kod/u)).not.toBeInTheDocument();

    releaseShare();

    expect(await screen.findByRole('img', { name: 'Kod QR pada podpisu' })).toBeVisible();
    expect(screen.getByText(/Zeskanuj kod/u)).toBeVisible();
    expect(shareCalls).toBe(1);
  });

  it('discovers a recently polling global pad session as connected', async () => {
    const createdAt = new Date().toISOString();
    let sessionMode: 'private' | 'shared' = 'private';
    installEmptySharedPadHandlers();
    server.use(
      http.get('/api/pad-sessions/active', () =>
        HttpResponse.json({
          ok: true,
          data: {
            session: {
              id: '55555555-5555-4555-8555-555555555555',
              tenantId: 'tenant-1',
              createdBy: 'user-owner',
              mode: sessionMode,
              status: 'active',
              createdAt,
              expiresAt: new Date(Date.now() + 14_400_000).toISOString(),
              lastPolledAt: new Date().toISOString(),
              currentRequest: null,
            },
          },
        }),
      ),
      http.post('/api/pad-sessions/:sessionId/consume', () =>
        HttpResponse.json({
          ok: true,
          data: {
            submittedStrokes: null,
            lastPolledAt: new Date().toISOString(),
            participants: [],
            submissions: [],
          },
        }),
      ),
      http.post('/api/pad-sessions/:sessionId/share', () => {
        sessionMode = 'shared';
        return HttpResponse.json({
          ok: true,
          data: {
            session: {
              id: SHARED_SESSION_ID,
              tenantId: 'tenant-1',
              createdBy: 'user-owner',
              mode: 'shared',
              status: 'active',
              createdAt,
              expiresAt: new Date(Date.now() + 14_400_000).toISOString(),
              lastPolledAt: new Date().toISOString(),
              currentRequest: null,
              currentDocument: null,
            },
          },
        });
      }),
    );

    await renderPage();

    const status = await screen.findByRole('button', { name: 'Pad połączony' });
    expect(status).toBeVisible();
    expect(screen.getByRole('button', { name: 'Poproś pad o podpis' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Pad QR' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', {
        name: 'Automatycznie proś pad o podpis',
      }),
    ).not.toBeInTheDocument();
    fireEvent.click(status);
    expect(await screen.findByRole('dialog', { name: 'Pad QR' })).toBeVisible();
  });

  it('materializes an attributed shared-tray signature as a selected stamp', async () => {
    installSharedTrayHandlers();
    await renderPage();
    await signingCanvas();

    const tray = await screen.findByRole('button', {
      name: 'Podpisy: Weronika (1)',
    });
    fireEvent.click(tray);
    expect(await screen.findByText('Podpisy do umieszczenia')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Umieść' }));

    expect(await screen.findByText('Wybrany odcisk: strona 1')).toBeVisible();
    expect(screen.getByText('Podpis: Weronika')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Podpisy: Weronika (1)' })).not.toBeInTheDocument();
  });

  it('retries sharing the current document at the poll pace until it succeeds', async () => {
    installSharedTrayHandlers();
    const syncCallTimes: number[] = [];
    server.use(
      http.post('/api/pad-sessions/:sessionId/document', () => {
        syncCallTimes.push(performance.now());
        return syncCallTimes.length < 3
          ? HttpResponse.json(
              { ok: false, error: { code: 'internal', message: 'Chwilowy błąd' } },
              { status: 500 },
            )
          : HttpResponse.json({ ok: true, data: { document: queuedPadSubmission.document } });
      }),
    );
    await renderPage();
    await signingCanvas();
    await waitFor(() => expect(syncCallTimes).toHaveLength(3), { timeout: 10_000 });
    const gaps = syncCallTimes.slice(1).map((time, index) => time - (syncCallTimes[index] ?? 0));
    for (const gap of gaps) expect(gap).toBeGreaterThan(1000);

    await new Promise((resolve) => window.setTimeout(resolve, 1700));
    expect(syncCallTimes).toHaveLength(3);
  }, 15_000);

  it('holds mass navigation until a consumed tray signature becomes a stamp', async () => {
    let releasePlacement = () => {};
    installSharedTrayHandlers(new Promise<void>((resolve) => {
      releasePlacement = resolve;
    }));
    await renderPage(
      `/app/documents/${DOCUMENT_ID}/sign/${SOURCE_ID}?tryb=masowe&podpisane=0&pominiete=0&razem=1`,
    );
    await signingCanvas();
    const next = await enabledButton('Dalej');
    const close = await enabledButton('Zamknij');
    try {
      fireEvent.click(await screen.findByRole('button', { name: 'Podpisy: Weronika (1)' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Umieść' }));
      await waitFor(() => {
        expect(screen.queryByText('Podpisy: Weronika (1)')).not.toBeInTheDocument();
      });
      expect(next).toBeDisabled();
      expect(close).toBeDisabled();
    } finally {
      releasePlacement();
    }
    expect(await screen.findByText('Podpis: Weronika')).toBeVisible();
    expect(next).toBeEnabled();
    expect(close).toBeEnabled();
  });

  it('confirms before advancing with unplaced shared-tray signatures', async () => {
    installSharedTrayHandlers();
    const { router } = await renderPage(
      `/app/documents/${DOCUMENT_ID}/sign/${SOURCE_ID}?tryb=masowe&podpisane=0&pominiete=0&razem=1`,
    );
    await signingCanvas();
    expect(await screen.findByRole('button', { name: 'Podpisy: Weronika (1)' })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Dalej' }));
    expect(
      await screen.findByText('W skrzynce są nieumieszczone podpisy dla tego dokumentu.'),
    ).toBeVisible();
    expect(router.state.location.search.koniec).not.toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Odrzuć i przejdź dalej' }));
    expect(await screen.findByRole('heading', { name: 'Podsumowanie' })).toBeVisible();
    expect(screen.getByText('Pominięto 1')).toBeVisible();
  });

  const renderTwoItemQueue = () => {
    server.use(
      http.get('/api/documents/33333333-3333-4333-8333-333333333333', () =>
        HttpResponse.json({
          ok: true,
          data: {
            document: {
              ...document,
              id: '33333333-3333-4333-8333-333333333333',
              title: 'Druga umowa',
              files: [
                {
                  ...sourceFile,
                  id: '44444444-4444-4444-8444-444444444444',
                  documentId: '33333333-3333-4333-8333-333333333333',
                },
              ],
            },
          },
        }),
      ),
      http.get(
        '/api/documents/33333333-3333-4333-8333-333333333333/files/44444444-4444-4444-8444-444444444444/content',
        () =>
          new HttpResponse(new Uint8Array([37, 80, 68, 70]), {
            headers: { 'content-type': 'application/pdf' },
          }),
      ),
    );
    return renderPage(
      `/app/documents/${DOCUMENT_ID}/sign/${SOURCE_ID}?tryb=masowe&kolejka=33333333-3333-4333-8333-333333333333&pliki=44444444-4444-4444-8444-444444444444&podpisane=0&pominiete=0&razem=2`,
    );
  };

  it.each(['pending', 'late response without storage'])(
    'requests the next document exactly once when Auto-pad skips an unsigned request: %s',
    async (scenario) => {
      const pad = installPrivatePad();
      const requestedTitles: string[] = [];
      const late = scenario !== 'pending';
      const storage = late
        ? vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
            throw new Error('Storage unavailable');
          })
        : undefined;
      let releaseFirst = () => {};
      const firstResponse = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const secondRequestId = '77777777-7777-4777-8777-777777777777';
      server.use(
        http.post('/api/pad-sessions/:sessionId/request', async ({ request }) => {
          const { documentTitle } = padSessionRequestInputSchema.parse(await request.json());
          requestedTitles.push(documentTitle);
          const requestId = requestedTitles.length === 1 ? padRequestId : secondRequestId;
          if (requestId === padRequestId) {
            pad.requestId = requestId;
            if (late) await firstResponse;
          }
          return HttpResponse.json({ ok: true, data: { request: { requestId, documentTitle } } });
        }),
      );
      try {
        await renderTwoItemQueue();
        await signingCanvas();
        fireEvent.click(await enabledButton('Automatycznie proś pad o podpis'));
        await waitFor(() => expect(requestedTitles).toEqual([document.title]));
        if (late) await waitFor(() => expect(pad.polls).toBeGreaterThan(1));
        else await waitFor(() => expect(pad.consumes).toBeGreaterThan(0));
        fireEvent.click(await enabledButton('Dalej'));
        expect(await screen.findByRole('heading', { name: 'Druga umowa' })).toBeVisible();
        await signingCanvas();
        releaseFirst();
        await waitFor(() => expect(requestedTitles).toEqual([document.title, 'Druga umowa']));
        const polls = pad.polls;
        const consumes = pad.consumes;
        await waitFor(() => expect(pad.polls).toBeGreaterThan(polls + 1));
        expect(pad.consumes).toBe(consumes);
        pad.requestId = secondRequestId;
        await waitFor(() => expect(pad.consumes).toBeGreaterThan(consumes));
        expect(requestedTitles).toEqual([document.title, 'Druga umowa']);
        expect(pdfMocks.flatten).not.toHaveBeenCalled();
      } finally {
        releaseFirst();
        storage?.mockRestore();
      }
    },
  );

  it('does not replace a foreign private request with Auto-pad', async () => {
    const pad = installPrivatePad();
    pad.requestId = '77777777-7777-4777-8777-777777777777';
    await renderTwoItemQueue();
    await signingCanvas();
    fireEvent.click(await enabledButton('Automatycznie proś pad o podpis'));
    await waitFor(() => expect(pad.polls).toBeGreaterThan(1));
    expect(pad.requestId).toBe('77777777-7777-4777-8777-777777777777');
    expect(pad.consumes).toBe(0);
  });

  it('automatically requests the active mass-signing document when Auto-pad is on', async () => {
    const createdAt = new Date().toISOString();
    const requestedTitles: string[] = [];
    let activeRequestId: string | undefined;
    let submittedRequestId: string | undefined;
    installUploadHandlers();
    server.use(
      http.get('/api/pad-sessions/active', () =>
        HttpResponse.json({
          ok: true,
          data: {
            session: {
              id: '55555555-5555-4555-8555-555555555555',
              tenantId: 'tenant-1',
              createdBy: 'user-owner',
              status: 'active',
              createdAt,
              expiresAt: new Date(Date.now() + 14_400_000).toISOString(),
              lastPolledAt: new Date().toISOString(),
              currentRequest: activeRequestId && submittedRequestId !== activeRequestId
                ? { requestId: activeRequestId, documentTitle: document.title }
                : null,
            },
          },
        }),
      ),
      http.post('/api/pad-sessions/:sessionId/request', async ({ request }) => {
        const body = await request.json();
        const requestedTitle =
          typeof body === 'object' &&
          body !== null &&
          'documentTitle' in body &&
          typeof body.documentTitle === 'string'
            ? body.documentTitle
            : undefined;
        requestedTitles.push(requestedTitle ?? '');
        activeRequestId =
          requestedTitles.length === 1
            ? '66666666-6666-4666-8666-666666666666'
            : '77777777-7777-4777-8777-777777777777';
        return HttpResponse.json({
          ok: true,
          data: {
            request: {
              requestId: activeRequestId,
              documentTitle: requestedTitle ?? 'Umowa do podpisu',
            },
          },
        });
      }),
      http.post('/api/pad-sessions/:sessionId/consume', () => {
        const submittedStrokes =
          activeRequestId && submittedRequestId !== activeRequestId
            ? {
                requestId: activeRequestId,
                inkColor: 'black',
                sourceSize: { width: 834, height: 620 },
                contributedBy: {
                  accountId: 'user-pad',
                  label: 'Pad User',
                },
                strokes: [
                  {
                    points: [
                      { x: 0.2, y: 0.4, pressure: 0.5 },
                      { x: 0.8, y: 0.6, pressure: 0.5 },
                    ],
                  },
                ],
              }
            : null;
        if (submittedStrokes) submittedRequestId = submittedStrokes.requestId;
        return HttpResponse.json({
          ok: true,
          data: { submittedStrokes, lastPolledAt: new Date().toISOString() },
        });
      }),
    );
    const { router } = await renderTwoItemQueue();
    await signingCanvas();

    expect(screen.queryByRole('button', { name: 'Pad QR' })).not.toBeInTheDocument();
    const autoPadButton = screen.getByRole('button', {
      name: 'Automatycznie proś pad o podpis',
    });
    expect(autoPadButton).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(autoPadButton);

    await waitFor(() => expect(requestedTitles).toHaveLength(1));
    expect(requestedTitles).toEqual(['Umowa do podpisu']);
    expect(autoPadButton).toHaveAttribute('aria-pressed', 'true');
    expect(
      screen.getByRole('button', { name: 'Poproś pad o podpis' }),
    ).toBeDisabled();
    expect(await screen.findByText('Wybrany odcisk: strona 2')).toBeVisible();
    expect(requestedTitles).toHaveLength(1);

    fireEvent.click(await enabledButton('Dalej'));

    await waitFor(() =>
      expect(pdfMocks.flatten.mock.calls[0]?.[1]?.[0]?.stamp.contributedBy).toEqual({
        accountId: 'user-pad',
        label: 'Pad User',
      }),
    );

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        '/app/documents/33333333-3333-4333-8333-333333333333/sign/44444444-4444-4444-8444-444444444444',
      ),
    );
    await waitFor(() => expect(requestedTitles).toHaveLength(2));
    expect(requestedTitles).toEqual(['Umowa do podpisu', 'Druga umowa']);
    expect(
      screen.getByRole('button', {
        name: 'Automatycznie proś pad o podpis',
      }),
    ).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps the global QR pad session active when leaving the signing page', async () => {
    let closed = 0;
    installEmptySharedPadHandlers();
    server.use(
      http.post('/api/pad-sessions', () =>
        HttpResponse.json({
          ok: true,
          data: {
            secret: 'pad_secret',
            session: {
              id: '55555555-5555-4555-8555-555555555555',
              tenantId: 'tenant-1',
              createdBy: 'user-owner',
              mode: 'shared',
              status: 'active',
              createdAt: '2026-08-04T10:00:00.000Z',
              expiresAt: '2026-08-04T14:00:00.000Z',
              lastPolledAt: null,
              currentRequest: null,
            },
          },
        }),
      ),
      http.post('/api/pad-sessions/:sessionId/close', () => {
        closed += 1;
        return HttpResponse.json({ ok: true, data: { closed: true } });
      }),
    );

    const { unmount } = await renderPage();
    fireEvent.click(await enabledButton('Pad QR'));
    expect(await screen.findByRole('dialog', { name: 'Pad QR' })).toBeVisible();
    expect(await screen.findByRole('img', { name: 'Kod QR pada podpisu' })).toBeVisible();
    unmount();

    await waitFor(() => expect(closed).toBe(0));
  });

  it('keeps polling the remote pad while the page re-renders faster than the poll period', async () => {
    const requestId = '66666666-6666-4666-8666-666666666666';
    const createdAt = new Date().toISOString();
    let requested = false;
    let consumeCalls = 0;
    let storedStrokes: ReturnType<typeof makePrivateSubmittedStrokes> | null = null;
    server.use(
      http.get('/api/pad-sessions/active', () =>
        HttpResponse.json({
          ok: true,
          data: {
            session: {
              id: SHARED_SESSION_ID,
              tenantId: 'tenant-1',
              createdBy: 'user-owner',
              mode: 'private',
              status: 'active',
              createdAt,
              expiresAt: new Date(Date.now() + 14_400_000).toISOString(),
              lastPolledAt: new Date().toISOString(),
              currentRequest: storedStrokes ? { requestId, documentTitle: document.title } : null,
            },
          },
        }),
      ),
      http.post('/api/pad-sessions/:sessionId/request', () => {
        requested = true;
        storedStrokes = makePrivateSubmittedStrokes(requestId);
        return HttpResponse.json({
          ok: true,
          data: {
            request: { requestId, documentTitle: document.title },
          },
        });
      }),
      http.post('/api/pad-sessions/:sessionId/consume', () => {
        consumeCalls += 1;
        const submittedStrokes = storedStrokes;
        storedStrokes = null;
        return HttpResponse.json({
          ok: true,
          data: {
            submittedStrokes,
            lastPolledAt: new Date().toISOString(),
          },
        });
      }),
    );

    await renderPage();
    await signingCanvas();
    fireEvent.click(await enabledButton('Poproś pad o podpis'));
    await waitFor(() => expect(requested).toBe(true));

    const fingerToggle = screen.getByRole('button', { name: 'Rysowanie palcem' });
    let rerenders = 0;
    const rerenderTimer = window.setInterval(() => {
      rerenders += 1;
      fireEvent.click(fingerToggle);
    }, 200);
    try {
      expect(await screen.findByText('Wybrany odcisk: strona 1')).toBeVisible();
    } finally {
      window.clearInterval(rerenderTimer);
    }

    expect(rerenders).toBeGreaterThanOrEqual(3);
    expect(consumeCalls).toBeGreaterThanOrEqual(1);
  });

  it.each(['unbound', 'duplicated tab', 'superseded'])('leaves foreign private strokes untouched: %s', async (scenario) => {
    const pad = installPrivatePad();
    const foreignId = '77777777-7777-4777-8777-777777777777';
    if (scenario === 'duplicated tab') {
      window.sessionStorage.setItem(
        REMOTE_PAD_REQUEST_TARGETS_STORAGE_KEY,
        JSON.stringify({
          [foreignId]: '33333333-3333-4333-8333-333333333333:44444444-4444-4444-8444-444444444444',
        }),
      );
    }
    if (scenario !== 'superseded') pad.requestId = foreignId;
    await renderPage();
    await signingCanvas();
    const button = await screen.findByRole('button', { name: 'Poproś pad o podpis' });
    if (scenario === 'superseded') {
      fireEvent.click(await enabledButton('Poproś pad o podpis'));
      await waitFor(() => expect(window.sessionStorage.getItem(
        REMOTE_PAD_REQUEST_TARGETS_STORAGE_KEY,
      )).toContain(padRequestId));
      await waitFor(() => expect(button).toBeDisabled());
      pad.requestId = foreignId;
    }
    pad.strokes = makePrivateSubmittedStrokes(foreignId);
    await waitFor(() => expect(pad.polls + pad.consumes).toBeGreaterThan(1));
    expect(pad.consumes).toBe(0);
    await waitFor(() => expect(button).toBeEnabled());
    expect(pad.strokes).not.toBeNull();
    expect(screen.queryByText(/Wybrany odcisk/u)).not.toBeInTheDocument();
  });

  it('resumes its private request after remounting the same document', async () => {
    const pad = installPrivatePad();
    const first = await renderPage();
    await signingCanvas();
    fireEvent.click(await enabledButton('Poproś pad o podpis'));
    await waitFor(() => expect(window.sessionStorage.getItem(
      REMOTE_PAD_REQUEST_TARGETS_STORAGE_KEY,
    )).toBe(JSON.stringify({ [padRequestId]: `${DOCUMENT_ID}:${SOURCE_ID}` })));
    first.unmount();
    pad.strokes = makePrivateSubmittedStrokes(padRequestId);
    await renderPage();
    expect(await screen.findByText('Wybrany odcisk: strona 1')).toBeVisible();
    expect(pad.consumes).toBe(1);
  });

  it('keeps polling the shared pad tray without a private request binding', async () => {
    installSharedTrayHandlers();
    await renderPage();
    expect(await screen.findByRole('button', { name: /^Podpisy: /u })).toBeVisible();
  });

  it('stays connected and keeps private pad strokes that arrive before the page is ready', async () => {
    const requestId = '66666666-6666-4666-8666-666666666666';
    const createdAt = new Date().toISOString();
    window.sessionStorage.setItem(
      REMOTE_PAD_REQUEST_TARGETS_STORAGE_KEY,
      JSON.stringify({ [requestId]: `${DOCUMENT_ID}:${SOURCE_ID}` }),
    );
    let consumeCalls = 0;
    let storedStrokes: ReturnType<typeof makePrivateSubmittedStrokes> | null =
      makePrivateSubmittedStrokes(requestId);
    server.use(
      http.get('/api/pad-sessions/active', () =>
        HttpResponse.json({
          ok: true,
          data: {
            session: {
              id: SHARED_SESSION_ID,
              tenantId: 'tenant-1',
              createdBy: 'user-owner',
              mode: 'private',
              status: 'active',
              createdAt,
              expiresAt: new Date(Date.now() + 14_400_000).toISOString(),
              lastPolledAt: new Date(Date.now() - 3800).toISOString(),
              currentRequest: { requestId, documentTitle: document.title },
            },
          },
        }),
      ),
      http.post('/api/pad-sessions/:sessionId/consume', () => {
        consumeCalls += 1;
        const submittedStrokes = storedStrokes;
        storedStrokes = null;
        return HttpResponse.json({
          ok: true,
          data: {
            submittedStrokes,
            lastPolledAt: new Date().toISOString(),
          },
        });
      }),
    );

    const defaultRender = vi.mocked(renderSourcePage).getMockImplementation();
    if (!defaultRender) throw new Error('Missing renderSourcePage mock');
    let releasePage: (() => void) | undefined;
    const pageGate = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    vi.mocked(renderSourcePage).mockImplementationOnce(async (...args) => {
      await pageGate;
      return defaultRender(...args);
    });

    try {
      await renderPage();
      expect(await screen.findByRole('button', { name: 'Pad połączony' })).toBeVisible();
      const canvas = await screen.findByRole('application', {
        name: 'Powierzchnia do rysowania podpisu',
      });
      await waitFor(() => expect(canvas).toHaveAttribute('aria-busy', 'true'));

      await new Promise((resolve) => window.setTimeout(resolve, 1450));
      expect(consumeCalls).toBeGreaterThanOrEqual(1);
      expect(storedStrokes).toBeNull();
      expect(screen.getByRole('button', { name: 'Pad połączony' })).toBeVisible();

      releasePage?.();
      await signingCanvas();

      expect(screen.getByRole('button', { name: 'Pad połączony' })).toBeVisible();
      expect(await screen.findByText('Wybrany odcisk: strona 1')).toBeVisible();
    } finally {
      releasePage?.();
    }
  });

  it('materializes private pad strokes when a poll response arrives while the page is re-rendering', async () => {
    const requestId = '66666666-6666-4666-8666-666666666666';
    const createdAt = new Date().toISOString();
    let storedStrokes: ReturnType<typeof makePrivateSubmittedStrokes> | null = null;
    let markConsumeStarted: (() => void) | undefined;
    const consumeStarted = new Promise<void>((resolve) => {
      markConsumeStarted = resolve;
    });
    let releaseConsume: (() => void) | undefined;
    const consumeGate = new Promise<void>((resolve) => {
      releaseConsume = resolve;
    });
    server.use(
      http.get('/api/pad-sessions/active', () =>
        HttpResponse.json({
          ok: true,
          data: {
            session: {
              id: SHARED_SESSION_ID,
              tenantId: 'tenant-1',
              createdBy: 'user-owner',
              mode: 'private',
              status: 'active',
              createdAt,
              expiresAt: new Date(Date.now() + 14_400_000).toISOString(),
              lastPolledAt: new Date().toISOString(),
              currentRequest: storedStrokes ? { requestId, documentTitle: document.title } : null,
            },
          },
        }),
      ),
      http.post('/api/pad-sessions/:sessionId/request', () => {
        storedStrokes = makePrivateSubmittedStrokes(requestId);
        return HttpResponse.json({
          ok: true,
          data: {
            request: { requestId, documentTitle: document.title },
          },
        });
      }),
      http.post('/api/pad-sessions/:sessionId/consume', async () => {
        if (storedStrokes) {
          markConsumeStarted?.();
          await consumeGate;
        }
        const submittedStrokes = storedStrokes;
        storedStrokes = null;
        return HttpResponse.json({
          ok: true,
          data: {
            submittedStrokes,
            lastPolledAt: new Date().toISOString(),
          },
        });
      }),
    );

    const defaultRender = vi.mocked(renderSourcePage).getMockImplementation();
    if (!defaultRender) throw new Error('Missing renderSourcePage mock');
    let releasePage2: (() => void) | undefined;
    const page2Gate = new Promise<void>((resolve) => {
      releasePage2 = resolve;
    });

    try {
      await renderPage();
      const canvas = await signingCanvas();
      fireEvent.click(await enabledButton('Poproś pad o podpis'));
      await consumeStarted;

      vi.mocked(renderSourcePage).mockImplementationOnce(async (...args) => {
        await page2Gate;
        return defaultRender(...args);
      });
      fireEvent.click(screen.getByRole('button', { name: /Następna/u }));
      await waitFor(() => expect(canvas).toHaveAttribute('aria-busy', 'true'));

      releaseConsume?.();
      await new Promise((resolve) => window.setTimeout(resolve, 50));

      releasePage2?.();
      await signingCanvas();

      expect(await screen.findByText('Wybrany odcisk: strona 2')).toBeVisible();
    } finally {
      releaseConsume?.();
      releasePage2?.();
    }
  });

  it('leaves early strokes on the pad until the request response identifies their target', async () => {
    const requestId = '66666666-6666-4666-8666-666666666666';
    const createdAt = new Date().toISOString();
    let markRequestStarted: (() => void) | undefined;
    const requestStarted = new Promise<void>((resolve) => {
      markRequestStarted = resolve;
    });
    let releaseRequest: (() => void) | undefined;
    const requestGate = new Promise<void>((resolve) => {
      releaseRequest = resolve;
    });
    let storedStrokes: ReturnType<typeof makePrivateSubmittedStrokes> | null = null;
    server.use(
      http.get('/api/pad-sessions/active', () =>
        HttpResponse.json({
          ok: true,
          data: {
            session: {
              id: SHARED_SESSION_ID,
              tenantId: 'tenant-1',
              createdBy: 'user-owner',
              mode: 'private',
              status: 'active',
              createdAt,
              expiresAt: new Date(Date.now() + 14_400_000).toISOString(),
              lastPolledAt: new Date().toISOString(),
              currentRequest: storedStrokes ? { requestId, documentTitle: document.title } : null,
            },
          },
        }),
      ),
      http.post('/api/pad-sessions/:sessionId/request', async () => {
        storedStrokes = makePrivateSubmittedStrokes(requestId);
        markRequestStarted?.();
        await requestGate;
        return HttpResponse.json({
          ok: true,
          data: {
            request: { requestId, documentTitle: document.title },
          },
        });
      }),
      http.post('/api/pad-sessions/:sessionId/consume', async () => {
        const submittedStrokes = storedStrokes;
        storedStrokes = null;
        return HttpResponse.json({
          ok: true,
          data: {
            submittedStrokes,
            lastPolledAt: new Date().toISOString(),
          },
        });
      }),
    );

    try {
      await renderPage();
      await signingCanvas();

      fireEvent.click(await enabledButton('Poproś pad o podpis'));
      await requestStarted;
      await new Promise((resolve) => window.setTimeout(resolve, 1450));
      expect(storedStrokes).not.toBeNull();
      releaseRequest?.();
      expect(await screen.findByText('Wybrany odcisk: strona 1')).toBeVisible();
    } finally {
      markRequestStarted?.();
      releaseRequest?.();
    }
  });

  it('drops stale private pad strokes after switching documents during an in-flight poll', async () => {
    const requestId = '66666666-6666-4666-8666-666666666666';
    const createdAt = new Date().toISOString();
    let storedStrokes: ReturnType<typeof makePrivateSubmittedStrokes> | null = null;
    let markConsumeStarted: (() => void) | undefined;
    const consumeStarted = new Promise<void>((resolve) => {
      markConsumeStarted = resolve;
    });
    let releaseConsume: (() => void) | undefined;
    const consumeGate = new Promise<void>((resolve) => {
      releaseConsume = resolve;
    });
    server.use(
      http.get('/api/pad-sessions/active', () =>
        HttpResponse.json({
          ok: true,
          data: {
            session: {
              id: SHARED_SESSION_ID,
              tenantId: 'tenant-1',
              createdBy: 'user-owner',
              mode: 'private',
              status: 'active',
              createdAt,
              expiresAt: new Date(Date.now() + 14_400_000).toISOString(),
              lastPolledAt: new Date().toISOString(),
              currentRequest: storedStrokes ? { requestId, documentTitle: document.title } : null,
            },
          },
        }),
      ),
      http.post('/api/pad-sessions/:sessionId/request', () => {
        storedStrokes = makePrivateSubmittedStrokes(requestId);
        return HttpResponse.json({
          ok: true,
          data: {
            request: { requestId, documentTitle: document.title },
          },
        });
      }),
      http.post('/api/pad-sessions/:sessionId/consume', async () => {
        if (storedStrokes) {
          markConsumeStarted?.();
          await consumeGate;
        }
        const submittedStrokes = storedStrokes;
        storedStrokes = null;
        return HttpResponse.json({
          ok: true,
          data: {
            submittedStrokes,
            lastPolledAt: new Date().toISOString(),
          },
        });
      }),
      http.get('/api/documents/33333333-3333-4333-8333-333333333333', () =>
        HttpResponse.json({
          ok: true,
          data: {
            document: {
              ...document,
              id: '33333333-3333-4333-8333-333333333333',
              title: 'Druga umowa',
              files: [
                {
                  ...sourceFile,
                  id: '44444444-4444-4444-8444-444444444444',
                  documentId: '33333333-3333-4333-8333-333333333333',
                },
              ],
            },
          },
        }),
      ),
      http.get(
        '/api/documents/33333333-3333-4333-8333-333333333333/files/44444444-4444-4444-8444-444444444444/content',
        () =>
          new HttpResponse(new Uint8Array([37, 80, 68, 70]), {
            headers: { 'content-type': 'application/pdf' },
          }),
      ),
    );

    try {
      await renderPage(
        `/app/documents/${DOCUMENT_ID}/sign/${SOURCE_ID}?tryb=masowe&kolejka=33333333-3333-4333-8333-333333333333&pliki=44444444-4444-4444-8444-444444444444&podpisane=0&pominiete=0&razem=2`,
      );
      await signingCanvas();
      fireEvent.click(await enabledButton('Poproś pad o podpis'));
      await consumeStarted;

      fireEvent.click(await enabledButton('Dalej'));
      expect(await screen.findByRole('heading', { name: 'Druga umowa' })).toBeVisible();
      await signingCanvas();

      releaseConsume?.();
      await enabledButton('Poproś pad o podpis');
      expect(screen.queryByText(/Wybrany odcisk/u)).not.toBeInTheDocument();
    } finally {
      releaseConsume?.();
    }
  });

  it('shares an existing active pad session when Pad QR is clicked before state mirrors the query', async () => {
    let releaseDiscovery: (() => void) | undefined;
    const discoveryGate = new Promise<void>((resolve) => {
      releaseDiscovery = resolve;
    });
    let createCalls = 0;
    let shareCalls = 0;
    let sessionMode: 'private' | 'shared' = 'private';
    installEmptySharedPadHandlers();
    server.use(
      http.get('/api/pad-sessions/active', async () => {
        await discoveryGate;
        return HttpResponse.json({
          ok: true,
          data: {
            session: {
              id: SHARED_SESSION_ID,
              tenantId: 'tenant-1',
              createdBy: 'user-owner',
              mode: sessionMode,
              status: 'active',
              createdAt: '2026-08-04T10:00:00.000Z',
              expiresAt: '2099-08-04T14:00:00.000Z',
              lastPolledAt: null,
              currentRequest: null,
              currentDocument: null,
            },
          },
        });
      }),
      http.post('/api/pad-sessions', () => {
        createCalls += 1;
        return HttpResponse.json({
          ok: true,
          data: {
            secret: 'new_secret',
            session: {
              id: '99999999-9999-4999-8999-999999999999',
              tenantId: 'tenant-1',
              createdBy: 'user-owner',
              mode: 'shared',
              status: 'active',
              createdAt: '2026-08-04T10:00:00.000Z',
              expiresAt: '2099-08-04T14:00:00.000Z',
              lastPolledAt: null,
              currentRequest: null,
              currentDocument: null,
            },
          },
        });
      }),
      http.post('/api/pad-sessions/:sessionId/share', () => {
        shareCalls += 1;
        sessionMode = 'shared';
        return HttpResponse.json({
          ok: true,
          data: {
            session: {
              id: SHARED_SESSION_ID,
              tenantId: 'tenant-1',
              createdBy: 'user-owner',
              mode: 'shared',
              status: 'active',
              createdAt: '2026-08-04T10:00:00.000Z',
              expiresAt: '2099-08-04T14:00:00.000Z',
              lastPolledAt: null,
              currentRequest: null,
              currentDocument: null,
            },
          },
        });
      }),
    );

    await renderPage();
    const button = await screen.findByRole('button', { name: 'Pad QR' });
    expect(button).toBeDisabled();

    let clicked = false;
    const observer = new MutationObserver(() => {
      if (!clicked && !button.hasAttribute('disabled')) {
        clicked = true;
        observer.disconnect();
        button.click();
      }
    });
    observer.observe(button, { attributes: true, attributeFilter: ['disabled'] });
    try {
      releaseDiscovery?.();
      expect(await screen.findByRole('dialog', { name: 'Pad QR' })).toBeVisible();
      expect(await screen.findByRole('img', { name: 'Kod QR pada podpisu' })).toBeVisible();
      expect(clicked).toBe(true);
      expect(shareCalls).toBe(1);
      expect(createCalls).toBe(0);
    } finally {
      observer.disconnect();
      releaseDiscovery?.();
    }
  });

  it('captures pointer strokes and supports undo, pointercancel and clear', async () => {
    await renderPage();
    const save = await screen.findByRole('button', {
      name: 'Zapisz podpisany PDF',
    });
    expect(save).toBeDisabled();

    await drawStroke();
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Cofnij kreskę' }));
    expect(save).toBeDisabled();

    await drawStroke({ cancel: true });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Wyczyść' }));
    expect(save).toBeDisabled();
  });

  it('keeps touch from inking by default in draw mode while pen inks', async () => {
    await renderPage();
    const save = await screen.findByRole('button', {
      name: 'Zapisz podpisany PDF',
    });
    const canvas = await signingCanvas();

    fireEvent.pointerDown(canvas, {
      pointerId: 11,
      pointerType: 'touch',
      clientX: 20,
      clientY: 30,
      pressure: 0.5,
    });
    fireEvent.pointerMove(canvas, {
      pointerId: 11,
      pointerType: 'touch',
      clientX: 80,
      clientY: 90,
      pressure: 0.5,
    });
    fireEvent(
      canvas,
      new PointerEvent('pointerup', {
        pointerId: 11,
        pointerType: 'touch',
        bubbles: true,
      }),
    );

    expect(canvas.setPointerCapture).not.toHaveBeenCalledWith(11);
    expect(save).toBeDisabled();

    await drawStroke({ pointerId: 12, pointerType: 'pen' });
    await waitFor(() => expect(save).toBeEnabled());
  });

  it('keeps Przesuń from inking and lets Rysuj ink with pen', async () => {
    await renderPage();
    const save = await screen.findByRole('button', {
      name: 'Zapisz podpisany PDF',
    });
    const canvas = await signingCanvas();

    fireEvent.click(screen.getByRole('button', { name: 'Przesuń' }));
    fireEvent.pointerDown(canvas, {
      pointerId: 21,
      pointerType: 'pen',
      clientX: 20,
      clientY: 30,
      pressure: 0.4,
    });
    fireEvent.pointerMove(canvas, {
      pointerId: 21,
      pointerType: 'pen',
      clientX: 80,
      clientY: 90,
      pressure: 0.7,
    });
    fireEvent(
      canvas,
      new PointerEvent('pointerup', {
        pointerId: 21,
        pointerType: 'pen',
        bubbles: true,
      }),
    );

    expect(canvas.setPointerCapture).not.toHaveBeenCalledWith(21);
    expect(save).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Rysuj' }));
    await drawStroke({ pointerId: 22, pointerType: 'pen' });
    await waitFor(() => expect(save).toBeEnabled());
  });

  it('keeps the current gesture mode when a selected toggle emits no next value', async () => {
    await renderPage();
    const save = await screen.findByRole('button', {
      name: 'Zapisz podpisany PDF',
    });
    const canvas = await signingCanvas();

    fireEvent.click(screen.getByRole('button', { name: 'Rysuj' }));
    fireEvent.pointerDown(canvas, {
      pointerId: 27,
      pointerType: 'pen',
      clientX: 20,
      clientY: 30,
      pressure: 0.4,
    });
    fireEvent(
      canvas,
      new PointerEvent('pointerup', {
        pointerId: 27,
        pointerType: 'pen',
        bubbles: true,
      }),
    );

    await waitFor(() => expect(save).toBeEnabled());
  });

  it('draws touch strokes when finger drawing is enabled', async () => {
    await renderPage();
    const save = await screen.findByRole('button', {
      name: 'Zapisz podpisany PDF',
    });
    expect(save).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Rysowanie palcem' }));
    await drawStroke({ pointerId: 13, pointerType: 'touch' });

    await waitFor(() => expect(save).toBeEnabled());
  });

  it('draws large touch contacts when finger drawing is enabled', async () => {
    await renderPage();
    const save = await screen.findByRole('button', {
      name: 'Zapisz podpisany PDF',
    });
    const canvas = await signingCanvas();
    fireEvent.click(screen.getByRole('button', { name: 'Rysowanie palcem' }));

    fireEvent.pointerDown(canvas, {
      pointerId: 23,
      pointerType: 'touch',
      clientX: 20,
      clientY: 30,
      pressure: 0.5,
      width: 60,
      height: 44,
    });
    fireEvent.pointerMove(canvas, {
      pointerId: 23,
      pointerType: 'touch',
      clientX: 80,
      clientY: 90,
      pressure: 0.5,
      width: 60,
      height: 44,
    });
    fireEvent(
      canvas,
      new PointerEvent('pointerup', {
        pointerId: 23,
        pointerType: 'touch',
        bubbles: true,
      }),
    );

    expect(canvas.setPointerCapture).toHaveBeenCalledWith(23);
    await waitFor(() => expect(save).toBeEnabled());
  });

  it('cancels touch ink while a pen pointer is active', async () => {
    installUploadHandlers();
    await renderPage();
    const canvas = await signingCanvas();
    fireEvent.click(screen.getByRole('button', { name: 'Rysowanie palcem' }));

    fireEvent.pointerDown(canvas, {
      pointerId: 24,
      pointerType: 'touch',
      clientX: 20,
      clientY: 30,
      pressure: 0.5,
      width: 12,
      height: 12,
    });
    fireEvent.pointerMove(canvas, {
      pointerId: 24,
      pointerType: 'touch',
      clientX: 50,
      clientY: 60,
      pressure: 0.5,
      width: 12,
      height: 12,
    });
    fireEvent.pointerDown(canvas, {
      pointerId: 25,
      pointerType: 'pen',
      clientX: 80,
      clientY: 90,
      pressure: 0.5,
    });
    fireEvent.pointerMove(canvas, {
      pointerId: 25,
      pointerType: 'pen',
      clientX: 120,
      clientY: 130,
      pressure: 0.8,
    });
    fireEvent(
      canvas,
      new PointerEvent('pointerup', {
        pointerId: 25,
        pointerType: 'pen',
        bubbles: true,
      }),
    );
    fireEvent(
      canvas,
      new PointerEvent('pointerup', {
        pointerId: 24,
        pointerType: 'touch',
        bubbles: true,
      }),
    );

    fireEvent.click(await enabledButton('Zapisz podpisany PDF'));
    await waitFor(() => expect(pdfMocks.flatten).toHaveBeenCalled());
    expect(pdfMocks.flatten.mock.calls[0]?.[1]?.[0]?.stamp.strokes).toHaveLength(1);
  });

  it('suppresses large touch contacts during the pen-priority window', async () => {
    await renderPage();
    const canvas = await signingCanvas();
    fireEvent.click(screen.getByRole('button', { name: 'Rysowanie palcem' }));

    fireEvent(
      canvas,
      pointerEventAt(
        'pointerdown',
        {
          pointerId: 53,
          pointerType: 'pen',
          clientX: 20,
          clientY: 30,
          pressure: 0.5,
        },
        100,
      ),
    );
    fireEvent(
      canvas,
      pointerEventAt(
        'pointerup',
        {
          pointerId: 53,
          pointerType: 'pen',
          clientX: 20,
          clientY: 30,
          pressure: 0,
        },
        100,
      ),
    );
    fireEvent.click(await enabledButton('Wyczyść'));
    fireEvent(
      canvas,
      pointerEventAt(
        'pointerdown',
        {
          pointerId: 54,
          pointerType: 'touch',
          clientX: 30,
          clientY: 40,
          pressure: 0.5,
          width: 60,
          height: 44,
        },
        600,
      ),
    );
    fireEvent(
      canvas,
      pointerEventAt(
        'pointermove',
        {
          pointerId: 54,
          pointerType: 'touch',
          clientX: 80,
          clientY: 90,
          pressure: 0.5,
          width: 60,
          height: 44,
        },
        620,
      ),
    );
    fireEvent(
      canvas,
      pointerEventAt(
        'pointerup',
        {
          pointerId: 54,
          pointerType: 'touch',
          clientX: 80,
          clientY: 90,
          pressure: 0,
          width: 60,
          height: 44,
        },
        630,
      ),
    );

    expect(canvas.setPointerCapture).not.toHaveBeenCalledWith(54);
    expect(screen.getByRole('button', { name: 'Zapisz podpisany PDF' })).toBeDisabled();
  });

  it('allows finger ink after the pen-priority window expires', async () => {
    await renderPage();
    const canvas = await signingCanvas();
    fireEvent.click(screen.getByRole('button', { name: 'Rysowanie palcem' }));

    fireEvent(
      canvas,
      pointerEventAt(
        'pointerdown',
        {
          pointerId: 51,
          pointerType: 'pen',
          clientX: 20,
          clientY: 30,
          pressure: 0.5,
        },
        100,
      ),
    );
    fireEvent(
      canvas,
      pointerEventAt(
        'pointerup',
        {
          pointerId: 51,
          pointerType: 'pen',
          clientX: 20,
          clientY: 30,
          pressure: 0,
        },
        100,
      ),
    );
    fireEvent.click(await enabledButton('Wyczyść'));
    fireEvent(
      canvas,
      pointerEventAt(
        'pointerdown',
        {
          pointerId: 52,
          pointerType: 'touch',
          clientX: 30,
          clientY: 40,
          pressure: 0.5,
          width: 12,
          height: 12,
        },
        601,
      ),
    );
    fireEvent(
      canvas,
      pointerEventAt(
        'pointermove',
        {
          pointerId: 52,
          pointerType: 'touch',
          clientX: 80,
          clientY: 90,
          pressure: 0.5,
          width: 12,
          height: 12,
        },
        650,
      ),
    );
    fireEvent(
      canvas,
      pointerEventAt(
        'pointerup',
        {
          pointerId: 52,
          pointerType: 'touch',
          clientX: 80,
          clientY: 90,
          pressure: 0,
          width: 12,
          height: 12,
        },
        660,
      ),
    );

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Zapisz podpisany PDF' })).toBeEnabled(),
    );
    expect(canvas.setPointerCapture).toHaveBeenCalledWith(52);
  });

  it('uses coalesced pointer samples for document ink', async () => {
    installUploadHandlers();
    await renderPage();
    const canvas = await signingCanvas();

    fireEvent.pointerDown(canvas, {
      pointerId: 26,
      pointerType: 'pen',
      clientX: 20,
      clientY: 30,
      pressure: 0.25,
    });
    fireEvent(
      canvas,
      pointerEventWithCoalesced(
        'pointermove',
        {
          pointerId: 26,
          pointerType: 'pen',
          clientX: 80,
          clientY: 90,
          pressure: 0.75,
        },
        [
          { clientX: 40, clientY: 50, pressure: 0.35 },
          { clientX: 60, clientY: 70, pressure: 0.55 },
          { clientX: 80, clientY: 90, pressure: 0.75 },
        ],
      ),
    );
    fireEvent(
      canvas,
      new PointerEvent('pointerup', {
        pointerId: 26,
        pointerType: 'pen',
        bubbles: true,
      }),
    );

    fireEvent.click(await enabledButton('Zapisz podpisany PDF'));
    await waitFor(() => expect(pdfMocks.flatten).toHaveBeenCalled());
    expect(
      pdfMocks.flatten.mock.calls[0]?.[1]?.[0]?.stamp.strokes[0]?.points,
    ).toHaveLength(4);
  });

  it('uses the pointer event as the document ink sample when coalescing is unavailable', async () => {
    installUploadHandlers();
    await renderPage();
    const canvas = await signingCanvas();

    fireEvent.pointerDown(canvas, {
      pointerId: 28,
      pointerType: 'pen',
      clientX: 20,
      clientY: 30,
      pressure: 0.25,
    });
    fireEvent.pointerMove(canvas, {
      pointerId: 28,
      pointerType: 'pen',
      clientX: 80,
      clientY: 90,
      pressure: 0.75,
    });
    fireEvent(
      canvas,
      new PointerEvent('pointerup', {
        pointerId: 28,
        pointerType: 'pen',
        bubbles: true,
      }),
    );

    fireEvent.click(await enabledButton('Zapisz podpisany PDF'));
    await waitFor(() => expect(pdfMocks.flatten).toHaveBeenCalled());
    expect(
      pdfMocks.flatten.mock.calls[0]?.[1]?.[0]?.stamp.strokes[0]?.points,
    ).toHaveLength(2);
  });

  it('opens the signature pad and places its ink as a stamp on the current page', async () => {
    installUploadHandlers();
    await renderPage();
    await signingCanvas();

    const nextPage = screen.getByRole('button', { name: /Następna/u });
    await waitFor(() => expect(nextPage).toBeEnabled());
    fireEvent.click(nextPage);
    await waitFor(() => expect(screen.getByText('Strona 2 z 2')).toBeInTheDocument());
    await signingCanvas();
    fireEvent.click(await enabledButton('Złóż podpis'));
    expect(
      await screen.findByRole('dialog', { name: 'Złóż podpis' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Użyj podpisu' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Granatowy' }));
    await drawSignaturePadStroke({
      pointerId: 31,
      pointerType: 'touch',
      width: 60,
      height: 44,
    });
    await drawSignaturePadStroke({ pointerId: 32, pointerType: 'pen' });
    fireEvent.click(screen.getByRole('button', { name: 'Użyj podpisu' }));

    expect(
      await screen.findByText('Wybrany odcisk: strona 2'),
    ).toBeInTheDocument();
    fireEvent.click(await enabledButton('Zapisz podpisany PDF'));
    await waitFor(() =>
      expect(pdfMocks.flatten).toHaveBeenCalledWith(
        expect.any(Uint8Array),
        [
          expect.objectContaining({
            stamp: expect.objectContaining({
              pageIndex: 1,
              inkColor: expect.objectContaining({ id: 'navy' }),
              contributedBy: { accountId: 'user-owner', label: 'Owner' },
              strokes: expect.arrayContaining([
                expect.objectContaining({ points: expect.any(Array) }),
              ]),
            }),
          }),
        ],
      ),
    );
  });

  it('cancels the signature pad without placing a stamp', async () => {
    await renderPage();
    await signingCanvas();

    fireEvent.click(await enabledButton('Złóż podpis'));
    const dialog = await screen.findByRole('dialog', { name: 'Złóż podpis' });
    await drawSignaturePadStroke({ pointerId: 33, pointerType: 'pen' });
    expect(within(dialog).getByRole('button', { name: 'Użyj podpisu' })).toBeEnabled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Anuluj' }));

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Złóż podpis' })).not.toBeInTheDocument(),
    );
    expect(screen.getByText('Odciski w sesji: 0')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Zapisz podpisany PDF' })).toBeDisabled();
  });

  it('reopens the signature pad with one tap after canceling it', async () => {
    await renderPage();
    await signingCanvas();

    fireEvent.click(await enabledButton('Złóż podpis'));
    const dialog = await screen.findByRole('dialog', { name: 'Złóż podpis' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Anuluj' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Złóż podpis' })).not.toBeInTheDocument(),
    );

    fireEvent.click(await enabledButton('Złóż podpis'));

    expect(await screen.findByRole('dialog', { name: 'Złóż podpis' })).toBeInTheDocument();
  });

  it('uses the selected navy ink for live canvas strokes', async () => {
    const context = installRecordingCanvasContext();
    await renderPage();

    await signingCanvas();
    fireEvent.click(screen.getByRole('button', { name: 'Granatowy' }));
    await drawStroke();

    await waitFor(() => expect(context.fillStyles).toContain('#2244aa'));
  });

  it('flattens and finalizes a new signed-digital PDF through direct upload', async () => {
    let uploaded:
      | { byteLength: number; contentType: string | null }
      | undefined;
    let finalized: unknown;
    server.use(
      http.post(
        `/api/documents/${DOCUMENT_ID}/files/upload-request`,
        () =>
          HttpResponse.json({
            ok: true,
            data: {
              upload: {
                kind: 'direct',
                key: 'signed-key',
                target: {
                  url: 'http://localhost/direct-signature',
                  method: 'PUT',
                  headers: {
                    'content-type': 'application/pdf',
                    'x-upload': 'signature',
                  },
                },
              },
            },
          }),
      ),
      http.put(
        'http://localhost/direct-signature',
        async ({ request }) => {
          uploaded = {
            byteLength: (await request.arrayBuffer()).byteLength,
            contentType: request.headers.get('content-type'),
          };
          return new HttpResponse(null, { status: 200 });
        },
      ),
      http.post(
        `/api/documents/${DOCUMENT_ID}/files/finalize`,
        async ({ request }) => {
          finalized = await request.json();
          return HttpResponse.json({
            ok: true,
            data: {
              file: {
                ...sourceFile,
                id: '33333333-3333-4333-8333-333333333333',
                role: 'signed-digital',
                fileName: 'oryginal-podpisany.pdf',
                sizeBytes: 2048,
                storageKey: 'signed-key',
              },
            },
          });
        },
      ),
    );
    await renderPage();
    await drawStroke();

    fireEvent.click(screen.getByRole('button', { name: 'Granatowy' }));
    const save = screen.getByRole('button', { name: 'Zapisz podpisany PDF' });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);

    await waitFor(() => expect(uploaded).toBeDefined());
    expect(pdfMocks.flatten).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      [
        expect.objectContaining({
          stamp: expect.objectContaining({
            pageIndex: 0,
            inkColor: expect.objectContaining({
              id: 'navy',
              canvasColor: '#2244aa',
              pdfColor: { red: 0.13, green: 0.27, blue: 0.67 },
            }),
          }),
          metrics: expect.objectContaining({
            cssWidth: 200,
            cssHeight: 300,
          }),
        }),
      ],
    );
    expect(uploaded).toEqual({
      byteLength: 2048,
      contentType: 'application/pdf',
    });
    expect(finalized).toEqual({
      key: 'signed-key',
      fileName: 'oryginal-podpisany.pdf',
      contentType: 'application/pdf',
      sizeBytes: 2048,
      role: 'signed-digital',
      contributorAccountIds: ['user-owner'],
    });
  });

  it('passes the signers box to flattening only for an enabled source target', async () => {
    installUploadHandlers();
    server.use(
      http.get('*/api/tenant-settings', () =>
        HttpResponse.json({
          ok: true,
          data: {
            settings: {
              tenantId: 'tenant-default',
              storeSignatureRecords: true,
              pdfSealEnabled: true,
              signatureBoxEnabled: true,
              dateMode: 'declared',
              sealCertificateSubject: 'Amazing Company Sp. z o.o.',
            },
          },
        }),
      ),
    );
    await renderPage();
    await drawStroke();

    fireEvent.click(await enabledButton('Zapisz podpisany PDF'));

    await waitFor(() => expect(pdfMocks.flatten).toHaveBeenCalled());
    expect(pdfMocks.flatten.mock.calls[0]?.[2]).toMatchObject({
      header: 'PODPISANO ELEKTRONICZNIE',
      sealCertificateSubject: 'AMAZING COMPANY SP. Z O.O.',
      entries: [
        {
          accountId: 'user-owner',
          name: 'Owner',
          signedAt: expect.stringMatching(/^01\.08\.2026 \d{2}:\d{2}$/u),
        },
      ],
    });
  });

  it('passes a cumulative signers box when the signed target has complete records', async () => {
    const priorDeclaredAt = new Date(2026, 6, 31, 18, 45).toISOString();
    const signedSource = {
      ...sourceFile,
      role: 'signed-digital' as const,
      fileName: 'oryginal-podpisany.pdf',
    };
    installUploadHandlers();
    server.use(
      http.get(`/api/documents/${DOCUMENT_ID}`, () =>
        HttpResponse.json({
          ok: true,
          data: { document: { ...document, files: [signedSource] } },
        }),
      ),
      http.get('*/api/tenant-settings', () =>
        HttpResponse.json({
          ok: true,
          data: {
            settings: {
              tenantId: 'tenant-default',
              storeSignatureRecords: true,
              pdfSealEnabled: true,
              signatureBoxEnabled: true,
              dateMode: 'declared',
              sealCertificateSubject: 'Amazing Company Sp. z o.o.',
            },
          },
        }),
      ),
      http.get(`/api/documents/${DOCUMENT_ID}/signature-records`, () =>
        HttpResponse.json({
          ok: true,
          data: {
            items: [
              {
                id: '99999999-9999-4999-8999-999999999999',
                tenantId: 'tenant-default',
                documentId: DOCUMENT_ID,
                fileId: SOURCE_ID,
                signedBy: 'user-weronika',
                payload: [
                  {
                    strokes: [
                      {
                        points: [{ x: 0.1, y: 0.2, pressure: 0.5 }],
                      },
                    ],
                    pageIndex: 0,
                    placement: { offsetX: 0, offsetY: 0, scale: 1 },
                    inkColor: 'black',
                    inkSize: 2,
                    contributedBy: 'user-weronika',
                  },
                ],
                seal: {
                  subject: 'CN=Archive',
                  declaredAt: priorDeclaredAt,
                  appliedAt: '2026-07-31T18:45:01.000Z',
                },
                createdAt: '2026-07-31T18:45:01.000Z',
                signerBoxEntries: [
                  {
                    accountId: 'user-weronika',
                    name: 'Weronika',
                    declaredAt: priorDeclaredAt,
                  },
                ],
              },
            ],
            nextCursor: null,
          },
        }),
      ),
    );
    await renderPage();
    await drawStroke();

    fireEvent.click(await enabledButton('Zapisz podpisany PDF'));

    await waitFor(() => expect(pdfMocks.flatten).toHaveBeenCalled());
    expect(pdfMocks.flatten.mock.calls[0]?.[2]?.entries).toEqual([
      {
        accountId: 'user-weronika',
        name: 'Weronika',
        signedAt: '31.07.2026 18:45',
      },
      {
        accountId: 'user-owner',
        name: 'Owner',
        signedAt: expect.stringMatching(/^01\.08\.2026 \d{2}:\d{2}$/u),
      },
    ]);
  });

  it('does not pass a new signers box when the signed target lacks records', async () => {
    const signedSource = {
      ...sourceFile,
      role: 'signed-digital' as const,
      fileName: 'oryginal-podpisany.pdf',
    };
    installUploadHandlers();
    server.use(
      http.get(`/api/documents/${DOCUMENT_ID}`, () =>
        HttpResponse.json({
          ok: true,
          data: { document: { ...document, files: [signedSource] } },
        }),
      ),
      http.get('*/api/tenant-settings', () =>
        HttpResponse.json({
          ok: true,
          data: {
            settings: {
              tenantId: 'tenant-default',
              storeSignatureRecords: true,
              pdfSealEnabled: true,
              signatureBoxEnabled: true,
              dateMode: 'declared',
              sealCertificateSubject: 'Amazing Company Sp. z o.o.',
            },
          },
        }),
      ),
    );
    await renderPage();
    await drawStroke();

    fireEvent.click(await enabledButton('Zapisz podpisany PDF'));

    await waitFor(() => expect(pdfMocks.flatten).toHaveBeenCalled());
    expect(pdfMocks.flatten.mock.calls[0]).toHaveLength(2);
  });

  it('stores the signature record before leaving the signing page', async () => {
    let recordStarted = false;
    let pathnameWhenRecordStored = '';
    let readPathname = () => '';
    let releaseRecord: (() => void) | undefined;
    const recordGate = new Promise<void>((resolve) => {
      releaseRecord = resolve;
    });
    const signingPath = `/app/documents/${DOCUMENT_ID}/sign/${SOURCE_ID}`;
    installUploadHandlers();
    server.use(
      http.post(
        `/api/documents/${DOCUMENT_ID}/signature-records`,
        async () => {
          recordStarted = true;
          await recordGate;
          pathnameWhenRecordStored = readPathname();
          return HttpResponse.json({
            ok: true,
            data: {
              signatureRecord: {
                id: '99999999-9999-4999-8999-999999999999',
                tenantId: 'tenant-default',
                documentId: DOCUMENT_ID,
                fileId: '44444444-4444-4444-8444-444444444444',
                signedBy: 'user-owner',
                payload: [
                  {
                    strokes: [
                      {
                        points: [{ x: 0.1, y: 0.2, pressure: 0.5 }],
                      },
                    ],
                    pageIndex: 0,
                    placement: { offsetX: 0, offsetY: 0, scale: 1 },
                    inkColor: 'black',
                    inkSize: 2,
                  },
                ],
                createdAt: '2026-08-07T10:00:00.000Z',
              },
            },
          });
        },
      ),
    );

    try {
      const { router } = await renderPage();
      readPathname = () => router.state.location.pathname;
      await drawStroke();
      fireEvent.click(await enabledButton('Zapisz podpisany PDF'));

      await waitFor(() => expect(recordStarted).toBe(true));
      expect(router.state.location.pathname).toBe(signingPath);

      releaseRecord?.();

      await waitFor(() =>
        expect(router.state.location.pathname).toBe(
          `/app/documents/${DOCUMENT_ID}`,
        ),
      );
      expect(pathnameWhenRecordStored).toBe(signingPath);
    } finally {
      releaseRecord?.();
    }
  });

  it('still leaves the signing page when signature-record storage fails', async () => {
    installUploadHandlers();
    server.use(
      http.post(`/api/documents/${DOCUMENT_ID}/signature-records`, () =>
        HttpResponse.json(
          { ok: false, error: { code: 'internal', message: 'offline' } },
          { status: 500 },
        ),
      ),
    );

    try {
      const { router } = await renderPage();
      await drawStroke();
      fireEvent.click(await enabledButton('Zapisz podpisany PDF'));

      await waitFor(() =>
        expect(router.state.location.pathname).toBe(
          `/app/documents/${DOCUMENT_ID}`,
        ),
      );
      expect(appNoticeStore.snapshot()?.message).toMatch(
        /nie udało się zachować zapisu podpisu/i,
      );
    } finally {
      appNoticeStore.dismiss();
    }
  });

  it('skips a mass-signing document with zero stamps and shows the summary', async () => {
    await renderPage(
      `/app/documents/${DOCUMENT_ID}/sign/${SOURCE_ID}?tryb=masowe&podpisane=0&pominiete=0&razem=1`,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Dalej' }));

    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Podsumowanie' })).toBeInTheDocument(),
    );
    expect(screen.getByText('Podpisano 0')).toBeInTheDocument();
    expect(screen.getByText('Pominięto 1')).toBeInTheDocument();
    expect(pdfMocks.flatten).not.toHaveBeenCalled();
  });

  it('renders the mass-signing PDF with the measured wizard fit box', async () => {
    const elementBounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 640, 480));
    try {
      await renderPage(
        `/app/documents/${DOCUMENT_ID}/sign/${SOURCE_ID}?tryb=masowe&podpisane=0&pominiete=0&razem=1`,
      );
      await signingCanvas();

      await waitFor(() =>
        expect(vi.mocked(renderSourcePage)).toHaveBeenCalledWith(
          expect.anything(),
          2,
          expect.any(HTMLCanvasElement),
          { width: 640, height: 480 },
        ),
      );
      expect(screen.getByText('Strona 2 z 2')).toBeVisible();
      const renderCount = vi.mocked(renderSourcePage).mock.calls.length;
      fireEvent(window, new Event('resize'));
      await waitFor(() =>
        expect(vi.mocked(renderSourcePage)).toHaveBeenCalledTimes(renderCount),
      );
    } finally {
      elementBounds.mockRestore();
    }
  });

  it('remeasures the mass-signing surface after the PDF resolves', async () => {
    let releasePdf: (() => void) | undefined;
    const pdfGate = new Promise<void>((resolve) => {
      releasePdf = resolve;
    });
    const loadImplementation = vi.mocked(loadSourcePdf).getMockImplementation();
    if (!loadImplementation) throw new Error('Missing PDF loader mock');
    vi.mocked(loadSourcePdf).mockImplementationOnce(async (bytes) => {
      await pdfGate;
      return loadImplementation(bytes);
    });
    const elementBounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValueOnce(new DOMRect(0, 0, 0, 0))
      .mockReturnValue(new DOMRect(0, 0, 800, 600));

    try {
      await renderPage(
        `/app/documents/${DOCUMENT_ID}/sign/${SOURCE_ID}?tryb=masowe&podpisane=0&pominiete=0&razem=1`,
      );
      const progress = await screen.findByRole('progressbar', {
        name: 'Ładowanie podglądu pliku',
      });
      expect(progress.parentElement).toHaveStyle({ position: 'absolute' });
      const measurementsBeforeLoad = elementBounds.mock.calls.length;

      releasePdf?.();
      await waitFor(() =>
        expect(elementBounds.mock.calls.length).toBeGreaterThan(measurementsBeforeLoad),
      );
      await waitFor(() =>
        expect(vi.mocked(renderSourcePage)).toHaveBeenCalledWith(
          expect.anything(),
          2,
          expect.any(HTMLCanvasElement),
          { width: 800, height: 600 },
        ),
      );
      await waitFor(() =>
        expect(
          screen.queryByRole('progressbar', { name: 'Ładowanie podglądu pliku' }),
        ).not.toBeInTheDocument(),
      );
    } finally {
      releasePdf?.();
      elementBounds.mockRestore();
    }
  });

  it('confirms before closing a mass-signing document with unsaved stamps', async () => {
    let closed = 0;
    installEmptySharedPadHandlers();
    server.use(
      http.post('/api/pad-sessions', () =>
        HttpResponse.json({
          ok: true,
          data: {
            secret: 'pad_secret',
            session: {
              id: '55555555-5555-4555-8555-555555555555',
              tenantId: 'tenant-1',
              createdBy: 'user-owner',
              mode: 'shared',
              status: 'active',
              createdAt: '2026-08-04T10:00:00.000Z',
              expiresAt: '2026-08-04T14:00:00.000Z',
              lastPolledAt: null,
              currentRequest: null,
            },
          },
        }),
      ),
      http.post('/api/pad-sessions/:sessionId/close', () => {
        closed += 1;
        return HttpResponse.json({ ok: true, data: { closed: true } });
      }),
    );
    const { router } = await renderPage(
      `/app/documents/${DOCUMENT_ID}/sign/${SOURCE_ID}?q=umowa&tryb=masowe&podpisane=0&pominiete=0&razem=1`,
    );
    await signingCanvas();

    fireEvent.click(await enabledButton('Pad QR'));
    const qrDialog = await screen.findByRole('dialog', { name: 'Pad QR' });
    expect(await within(qrDialog).findByRole('img', { name: 'Kod QR pada podpisu' })).toBeVisible();
    fireEvent.click(within(qrDialog).getByRole('button', { name: 'Schowaj kod QR' }));
    await waitFor(() => expect(qrDialog).not.toBeInTheDocument());

    fireEvent.click(await enabledButton('Złóż podpis'));
    await drawSignaturePadStroke({ pointerId: 55, pointerType: 'pen' });
    fireEvent.click(screen.getByRole('button', { name: 'Użyj podpisu' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Złóż podpis' })).not.toBeInTheDocument(),
    );
    expect(await screen.findByText('Wybrany odcisk: strona 2')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Zamknij' }));

    expect(await screen.findByText('Ten dokument ma niezapisane odciski.')).toBeVisible();
    expect(router.state.location.pathname).toBe(
      `/app/documents/${DOCUMENT_ID}/sign/${SOURCE_ID}`,
    );
    expect(closed).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: 'Wróć' }));
    await waitFor(() =>
      expect(screen.queryByText('Ten dokument ma niezapisane odciski.')).not.toBeInTheDocument(),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Zamknij' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Odrzuć i zamknij' }));

    await waitFor(() =>
      expect(router.state.location.pathname).toBe('/app/documents'),
    );
    expect(router.state.location.search).toMatchObject({ q: 'umowa' });
    expect(closed).toBe(0);
    expect(pdfMocks.flatten).not.toHaveBeenCalled();
  });

  it('observes the mass-signing fit box when ResizeObserver is available', async () => {
    const originalResizeObserver = window.ResizeObserver;
    const observe = vi.fn();
    const disconnect = vi.fn();
    class ResizeObserverStub {
      observe = observe;
      disconnect = disconnect;
      unobserve = vi.fn();
    }
    const elementBounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 640, 480));
    Object.defineProperty(window, 'ResizeObserver', {
      configurable: true,
      value: ResizeObserverStub,
    });
    try {
      const { unmount } = await renderPage(
        `/app/documents/${DOCUMENT_ID}/sign/${SOURCE_ID}?tryb=masowe&podpisane=0&pominiete=0&razem=1`,
      );
      await signingCanvas();

      expect(observe).toHaveBeenCalled();
      unmount();
      expect(disconnect).toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'ResizeObserver', {
        configurable: true,
        value: originalResizeObserver,
      });
      elementBounds.mockRestore();
    }
  });

  it('removes the selected mass-signing stamp before proceeding and skips the document', async () => {
    await renderPage(
      `/app/documents/${DOCUMENT_ID}/sign/${SOURCE_ID}?tryb=masowe&podpisane=0&pominiete=0&razem=1`,
    );
    await signingCanvas();

    fireEvent.click(await enabledButton('Złóż podpis'));
    await drawSignaturePadStroke({ pointerId: 43, pointerType: 'pen' });
    fireEvent.click(screen.getByRole('button', { name: 'Użyj podpisu' }));

    expect(await screen.findByText('Wybrany odcisk: strona 2')).toBeInTheDocument();
    fireEvent.click(await enabledButton('Usuń'));
    await waitFor(() =>
      expect(screen.queryByText('Wybrany odcisk: strona 2')).not.toBeInTheDocument(),
    );

    fireEvent.click(await enabledButton('Dalej'));

    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Podsumowanie' })).toBeInTheDocument(),
    );
    expect(screen.getByText('Podpisano 0')).toBeInTheDocument();
    expect(screen.getByText('Pominięto 1')).toBeInTheDocument();
    expect(pdfMocks.flatten).not.toHaveBeenCalled();
  });

  it('moves and resizes a mass-signing stamp away from the default corner before saving', async () => {
    installUploadHandlers();
    await renderPage(
      `/app/documents/${DOCUMENT_ID}/sign/${SOURCE_ID}?tryb=masowe&podpisane=0&pominiete=0&razem=1`,
    );
    await signingCanvas();

    fireEvent.click(await enabledButton('Złóż podpis'));
    await drawSignaturePadStroke({ pointerId: 44, pointerType: 'pen' });
    fireEvent.click(screen.getByRole('button', { name: 'Użyj podpisu' }));
    expect(await screen.findByText('Wybrany odcisk: strona 2')).toBeInTheDocument();

    const canvas = await signingCanvas();
    fireEvent.pointerDown(canvas, {
      pointerId: 45,
      pointerType: 'mouse',
      clientX: 170,
      clientY: 260,
      pressure: 0.5,
    });
    expect(canvas.setPointerCapture).toHaveBeenCalledWith(45);
    fireEvent.pointerMove(canvas, {
      pointerId: 45,
      pointerType: 'mouse',
      clientX: 100,
      clientY: 150,
      pressure: 0.5,
    });
    fireEvent(
      canvas,
      new PointerEvent('pointerup', {
        pointerId: 45,
        pointerType: 'mouse',
        bubbles: true,
      }),
    );
    fireEvent.change(screen.getByRole('slider', { name: 'Rozmiar' }), {
      target: { value: '150' },
    });
    const thickness = screen.getByRole('slider', { name: 'Grubość' });
    expect(thickness).toHaveValue('100');
    expect(thickness).toHaveAttribute('min', '50');
    expect(thickness).toHaveAttribute('max', '300');
    fireEvent.change(thickness, {
      target: { value: '300' },
    });

    fireEvent.click(await enabledButton('Dalej'));
    await waitFor(() => expect(pdfMocks.flatten).toHaveBeenCalled());
    const stamp = pdfMocks.flatten.mock.calls[0]?.[1]?.[0]?.stamp;
    expect(stamp?.placement.scale).toBe(1.5);
    expect(stamp?.inkSize).toBe(6);
    expect(stamp?.placement.offsetX).toBeLessThan(0.1);
    expect(stamp?.placement.offsetY).toBeLessThan(0.1);
    expect(stamp?.placement.offsetX).toBeGreaterThan(-0.2);
    expect(stamp?.placement.offsetY).toBeGreaterThan(-0.2);
  });

  it('proceeds with one tap after dragging and deselecting a mass-signing stamp', async () => {
    installUploadHandlers();
    await renderPage(
      `/app/documents/${DOCUMENT_ID}/sign/${SOURCE_ID}?tryb=masowe&podpisane=0&pominiete=0&razem=1`,
    );
    await signingCanvas();

    fireEvent.click(await enabledButton('Złóż podpis'));
    await drawSignaturePadStroke({ pointerId: 46, pointerType: 'pen' });
    fireEvent.click(screen.getByRole('button', { name: 'Użyj podpisu' }));
    expect(await screen.findByText('Wybrany odcisk: strona 2')).toBeInTheDocument();

    const canvas = await signingCanvas();
    fireEvent.pointerDown(canvas, {
      pointerId: 47,
      pointerType: 'touch',
      clientX: 170,
      clientY: 260,
      pressure: 0.5,
      width: 12,
      height: 12,
    });
    expect(canvas.setPointerCapture).toHaveBeenCalledWith(47);
    fireEvent.pointerMove(canvas, {
      pointerId: 47,
      pointerType: 'touch',
      clientX: 120,
      clientY: 210,
      pressure: 0.5,
      width: 12,
      height: 12,
    });
    fireEvent(
      canvas,
      new PointerEvent('pointerup', {
        pointerId: 47,
        pointerType: 'touch',
        bubbles: true,
      }),
    );
    expect(canvas.releasePointerCapture).toHaveBeenCalledWith(47);

    fireEvent.pointerDown(canvas, {
      pointerId: 48,
      pointerType: 'touch',
      clientX: 20,
      clientY: 20,
      pressure: 0.5,
      width: 12,
      height: 12,
    });
    fireEvent(
      canvas,
      new PointerEvent('pointerup', {
        pointerId: 48,
        pointerType: 'touch',
        bubbles: true,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText('Wybrany odcisk: strona 2')).not.toBeInTheDocument(),
    );

    fireEvent.click(await enabledButton('Dalej'));

    await waitFor(() => expect(pdfMocks.flatten).toHaveBeenCalledTimes(1));
  });

  it('shows a busy Dalej state and ignores extra taps during mass-signing upload', async () => {
    let releaseUpload: (() => void) | undefined;
    let uploadRequests = 0;
    server.use(
      http.post(
        `/api/documents/${DOCUMENT_ID}/files/upload-request`,
        async () => {
          uploadRequests += 1;
          await new Promise<void>((resolve) => {
            releaseUpload = resolve;
          });
          return HttpResponse.json({
            ok: true,
            data: {
              upload: {
                kind: 'server',
                key: 'signed-key',
              },
            },
          });
        },
      ),
      http.post(`/api/documents/${DOCUMENT_ID}/files/upload`, () =>
        HttpResponse.json({
          ok: true,
          data: {
            file: {
              ...sourceFile,
              id: '55555555-5555-4555-8555-555555555555',
              role: 'signed-digital',
              fileName: 'oryginal-podpisany.pdf',
              sizeBytes: 2048,
              storageKey: 'signed-key',
            },
          },
        }),
      ),
    );
    await renderPage(
      `/app/documents/${DOCUMENT_ID}/sign/${SOURCE_ID}?tryb=masowe&podpisane=0&pominiete=0&razem=1`,
    );
    await signingCanvas();

    fireEvent.click(await enabledButton('Złóż podpis'));
    await drawSignaturePadStroke({ pointerId: 49, pointerType: 'pen' });
    fireEvent.click(screen.getByRole('button', { name: 'Użyj podpisu' }));

    const proceed = await enabledButton('Dalej');
    fireEvent.click(proceed);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Zapisywanie…' })).toBeDisabled(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Zapisywanie…' }));
    expect(uploadRequests).toBe(1);

    releaseUpload?.();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Podsumowanie' })).toBeInTheDocument(),
    );
  });

  it('saves multiple mass-signing stamps, consumes the queue and counts the summary', async () => {
    installUploadHandlers();
    server.use(
      http.get('/api/documents/33333333-3333-4333-8333-333333333333', () =>
        HttpResponse.json({
          ok: true,
          data: {
            document: {
              ...document,
              id: '33333333-3333-4333-8333-333333333333',
              files: [
                {
                  ...sourceFile,
                  id: '44444444-4444-4444-8444-444444444444',
                  documentId: '33333333-3333-4333-8333-333333333333',
                },
              ],
            },
          },
        }),
      ),
      http.get(
        '/api/documents/33333333-3333-4333-8333-333333333333/files/44444444-4444-4444-8444-444444444444/content',
        () =>
          new HttpResponse(new Uint8Array([37, 80, 68, 70]), {
            headers: { 'content-type': 'application/pdf' },
          }),
      ),
    );
    const { router } = await renderPage(
      `/app/documents/${DOCUMENT_ID}/sign/${SOURCE_ID}?q=umowa&tryb=masowe&kolejka=33333333-3333-4333-8333-333333333333&pliki=44444444-4444-4444-8444-444444444444&podpisane=0&pominiete=0&razem=2`,
    );
    await signingCanvas();

    fireEvent.click(await enabledButton('Złóż podpis'));
    await drawSignaturePadStroke({ pointerId: 41, pointerType: 'pen' });
    fireEvent.click(screen.getByRole('button', { name: 'Użyj podpisu' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Złóż podpis' })).not.toBeInTheDocument(),
    );
    fireEvent.click(await enabledButton('Złóż podpis'));
    await drawSignaturePadStroke({ pointerId: 42, pointerType: 'pen' });
    fireEvent.click(screen.getByRole('button', { name: 'Użyj podpisu' }));

    fireEvent.click(await enabledButton('Dalej'));
    await waitFor(() =>
      expect(pdfMocks.flatten).toHaveBeenCalledWith(
        expect.any(Uint8Array),
        [
          expect.objectContaining({ stamp: expect.any(Object) }),
          expect.objectContaining({ stamp: expect.any(Object) }),
        ],
      ),
    );
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        '/app/documents/33333333-3333-4333-8333-333333333333/sign/44444444-4444-4444-8444-444444444444',
      ),
    );
    expect(router.state.location.search).toMatchObject({
      q: 'umowa',
      tryb: 'masowe',
      podpisane: 1,
      pominiete: 0,
      razem: 2,
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Dalej' }));
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Podsumowanie' })).toBeInTheDocument(),
    );
    expect(screen.getByText('Podpisano 1')).toBeInTheDocument();
    expect(screen.getByText('Pominięto 1')).toBeInTheDocument();
  });

  it('adds and removes a placed stamp on the current page', async () => {
    await renderPage();
    await drawStroke();

    fireEvent.click(await enabledButton('Przybij na tej stronie'));
    expect(
      await screen.findByText('Wybrany odcisk: strona 1'),
    ).toBeInTheDocument();
    expect(screen.getByText('Strona: 1 / 2')).toBeVisible();

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Przenieś odcisk na następną stronę',
      }),
    );

    expect(await screen.findByText('Wybrany odcisk: strona 2')).toBeVisible();
    expect(screen.getByText('Strona: 2 / 2')).toBeVisible();

    fireEvent.click(await enabledButton('Usuń'));

    expect(screen.getByText('Położenie bieżącego rysunku')).toBeInTheDocument();
  });

  it('drags an existing stamp with touch in pan mode', async () => {
    installUploadHandlers();
    await renderPage();
    await drawStroke();

    fireEvent.click(await enabledButton('Przybij na tej stronie'));
    expect(
      await screen.findByText('Wybrany odcisk: strona 1'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Przesuń' }));

    const canvas = await signingCanvas();
    fireEvent.pointerDown(canvas, {
      pointerId: 14,
      pointerType: 'touch',
      clientX: 154,
      clientY: 246,
      pressure: 0.5,
    });
    expect(canvas.setPointerCapture).toHaveBeenCalledWith(14);
    fireEvent.pointerMove(canvas, {
      pointerId: 14,
      pointerType: 'touch',
      clientX: 174,
      clientY: 276,
      pressure: 0.5,
    });
    fireEvent(
      canvas,
      new PointerEvent('pointerup', {
        pointerId: 14,
        pointerType: 'touch',
        bubbles: true,
      }),
    );

    fireEvent.click(await enabledButton('Zapisz podpisany PDF'));
    await waitFor(() =>
      expect(pdfMocks.flatten).toHaveBeenCalledWith(
        expect.any(Uint8Array),
        [
          expect.objectContaining({
            stamp: expect.objectContaining({
              placement: expect.objectContaining({
                offsetX: expect.closeTo(0.6, 5),
                offsetY: expect.closeTo(0.7, 5),
              }),
            }),
          }),
        ],
      ),
    );
  });

  it('starts a stamp drag while the page is still rendering', async () => {
    installUploadHandlers();
    await renderPage();
    await drawStroke();

    fireEvent.click(await enabledButton('Przybij na każdej stronie'));
    expect(
      await screen.findByText('Wybrany odcisk: strona 1'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Przesuń' }));
    const canvas = await signingCanvas();

    vi.mocked(renderSourcePage).mockImplementationOnce(
      () => new Promise<never>(() => {}),
    );
    fireEvent.click(screen.getByRole('button', { name: /Następna/u }));
    await waitFor(() => expect(canvas).toHaveAttribute('aria-busy', 'true'));

    fireEvent.pointerDown(canvas, {
      pointerId: 71,
      pointerType: 'touch',
      clientX: 154,
      clientY: 246,
      pressure: 0.5,
      width: 12,
      height: 12,
    });
    expect(canvas.setPointerCapture).toHaveBeenCalledWith(71);
  });

  it('keeps updating a selected stamp through a long touch drag', async () => {
    installUploadHandlers();
    await renderPage();
    await drawStroke();

    fireEvent.click(await enabledButton('Przybij na tej stronie'));
    expect(
      await screen.findByText('Wybrany odcisk: strona 1'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Przesuń' }));

    const canvas = await signingCanvas();
    expect(canvas).toHaveStyle({ touchAction: 'none' });
    const immediateTouchMove = new Event('touchmove', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      canvas.dispatchEvent(
        new PointerEvent('pointerdown', {
          pointerId: 56,
          pointerType: 'touch',
          clientX: 154,
          clientY: 246,
          pressure: 0.5,
          width: 12,
          height: 12,
          bubbles: true,
        }),
      );
      canvas.dispatchEvent(immediateTouchMove);
    });
    expect(immediateTouchMove.defaultPrevented).toBe(true);
    expect(canvas.setPointerCapture).toHaveBeenCalledWith(56);
    for (const point of [
      { clientX: 144, clientY: 231 },
      { clientX: 134, clientY: 216 },
      { clientX: 124, clientY: 201 },
      { clientX: 114, clientY: 186 },
      { clientX: 104, clientY: 171 },
      { clientX: 94, clientY: 156 },
      { clientX: 84, clientY: 141 },
      { clientX: 74, clientY: 126 },
      { clientX: 64, clientY: 111 },
      { clientX: 54, clientY: 96 },
    ]) {
      fireEvent.pointerMove(canvas, {
        pointerId: 56,
        pointerType: 'touch',
        clientX: point.clientX,
        clientY: point.clientY,
        pressure: 0.5,
        width: 12,
        height: 12,
      });
    }
    fireEvent(
      canvas,
      new PointerEvent('pointerup', {
        pointerId: 56,
        pointerType: 'touch',
        bubbles: true,
      }),
    );

    fireEvent.click(await enabledButton('Zapisz podpisany PDF'));
    await waitFor(() =>
      expect(pdfMocks.flatten).toHaveBeenCalledWith(
        expect.any(Uint8Array),
        [
          expect.objectContaining({
            stamp: expect.objectContaining({
              placement: expect.objectContaining({
                offsetX: expect.closeTo(0.02, 5),
                offsetY: expect.closeTo(0.12, 5),
              }),
            }),
          }),
        ],
      ),
    );
  });

  it('stamps the draft on every page before flattening', async () => {
    installUploadHandlers();
    await renderPage();
    await drawStroke();

    fireEvent.click(await enabledButton('Przybij na każdej stronie'));
    expect(
      await screen.findByText('Wybrany odcisk: strona 1'),
    ).toBeInTheDocument();
    fireEvent.click(await enabledButton('Zapisz podpisany PDF'));

    await waitFor(() =>
      expect(pdfMocks.flatten).toHaveBeenCalledWith(
        expect.any(Uint8Array),
        [
          expect.objectContaining({
            stamp: expect.objectContaining({ pageIndex: 0 }),
          }),
          expect.objectContaining({
            stamp: expect.objectContaining({ pageIndex: 1 }),
          }),
        ],
      ),
    );
  });
});
